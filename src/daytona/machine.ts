/**
 * A machine in Daytona for one run. It runs Docker, and Ash uses that as it
 * would this machine's own: the same images, private network and egress proxy.
 * What workers need is copied there, and the machine is deleted after the run.
 */

import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { createGzip } from "node:zlib";
import type { Remote } from "../docker/docker.js";
import { byLine, run, type Exec, type ExecOptions, type ExecResult } from "../util/exec.js";
import { writeInside } from "../util/files.js";
import { HostError, type RetryOptions } from "../util/retry.js";
import { Daytona, isGone, Toolbox, type LogPage, type Sandbox } from "./client.js";
import { listFolder, pack, type Entry } from "./tar.js";

/** Docker's own image for running Docker in, which Daytona starts by itself. */
export const MACHINE_IMAGE = "docker.io/library/docker:29-dind";

/** Daytona deletes the machine by itself after this long, whatever became of Ash. */
const LIFETIME_S = 12 * 60 * 60;
/** And after this long in which nothing ran there and nobody asked it for anything. */
const IDLE_S = 30 * 60;
/** Secrets last stored longer ago than this are from a run that never tidied up. */
const STALE_MS = (LIFETIME_S + 60 * 60) * 1000;
/** What the names of everything Ash makes in Daytona start with. */
export const PREFIX = "ash-";

const ROOT = "/srv/ash";
/** Where Daytona puts the certificate of the proxy that fills in secrets. */
const CA_FILE = "/etc/rlp/ca.pem";
/** The size of each piece of a folder on its way there. */
const PART = 16 * 1024 * 1024;
/** The most Ash brings back from one folder, in files and in bytes for each. */
const MAX_FILES = 2000;
const MAX_FILE = 1024 * 1024 * 1024;
const AT_ONCE = 8;

/** A secret that agents in the machine use without ever seeing its value. */
export interface HostedSecret {
  env: string;
  value: string;
  /** The only hosts Daytona sends the value to. */
  hosts: readonly string[];
}

export interface MachineOptions {
  /** Names the run: `owner-repo-12`. */
  run: string;
  cores: number;
  memoryGb: number;
  log: (line: string) => void;
  /** Who the files belong to there. */
  owner: { uid: number; gid: number };
  /** Folders that are copied there once, and from then on only change there. */
  once: readonly string[];
  /** Folders that start empty there, and whose contents stay there. */
  apart: readonly string[];
  retry?: RetryOptions;
}

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class DaytonaMachine implements Remote {
  private sandbox: Sandbox | undefined;
  private box: Toolbox | undefined;
  private readonly secrets: string[] = [];
  /** Where each folder is there, and what of it was sent. */
  private readonly places = new Map<string, string>();
  private readonly sent = new Map<string, Map<string, Entry>>();
  /** What each folder held there when Ash last brought it back. */
  private readonly seen = new Map<string, Map<string, string>>();
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly daytona: Daytona,
    private readonly opts: MachineOptions,
  ) {
    this.sleep = opts.retry?.sleep ?? pause;
  }

  /** Starts the machine, and waits until its Docker answers. */
  async start(): Promise<void> {
    const { log, run: name } = this.opts;
    const labels = { ash: "run", run: name };
    await this.sweep(labels);
    const image = await this.daytona.image(MACHINE_IMAGE, log);
    let sandbox = await this.daytona.create({
      idempotency_key: randomUUID(),
      image,
      labels,
      cores_max: this.opts.cores,
      memory_max_mib: this.opts.memoryGb * 1024,
      lifecycle_policy: {
        timeout_seconds: LIFETIME_S,
        on_timeout: "delete",
        idle_expiry_seconds: IDLE_S,
        on_idle_timeout: "delete",
      },
    });
    this.sandbox = sandbox;
    log(`Daytona: starting sandbox ${sandbox.id} (${this.size()})`);
    await this.until("the sandbox to start", 5, async () => {
      sandbox = await this.daytona.waitFor(sandbox.id, "running");
      if (["failed", "lost", "deleting", "deleted"].includes(sandbox.status))
        throw new Error(`Daytona couldn't start the sandbox: it is ${sandbox.status}`);
      return sandbox.status === "running";
    });
    const token = await this.daytona.accessToken(sandbox.id, LIFETIME_S);
    this.box = new Toolbox(sandbox, token, this.opts.retry);
    await this.until("Docker to start in the sandbox", 3, async () => {
      const r = await this.exec("docker", ["version", "--format", "{{.Server.Version}}"]);
      return r.code === 0;
    });
    await run(this.exec, "mkdir", ["-p", ROOT]);
  }

  private size(): string {
    return `up to ${String(this.opts.cores)} cores and ${String(this.opts.memoryGb)} GB`;
  }

  private async until(what: string, minutes: number, met: () => Promise<boolean>): Promise<void> {
    const end = Date.now() + minutes * 60_000;
    while (!(await met())) {
      if (Date.now() > end)
        throw new Error(`Waited ${String(minutes)} minutes for ${what} in Daytona`);
      await this.sleep(1000);
    }
  }

  /** Removes what earlier runs left because they were cut off. Never stops this one. */
  private async sweep(labels: Record<string, string>): Promise<void> {
    try {
      for (const s of await this.daytona.search(labels)) {
        this.opts.log(`Daytona: deleting sandbox ${s.id}, left by an earlier run of this ticket`);
        await this.daytona.delete(s.id);
      }
      for (const s of await this.daytona.secrets()) {
        if (s.name.startsWith(PREFIX) && Date.parse(s.updated_at) < Date.now() - STALE_MS)
          await this.daytona.deleteSecret(s.name);
      }
    } catch (err) {
      this.opts.log(`Daytona: couldn't look for leftovers: ${messageOf(err)}`);
    }
  }

  private get toolbox(): Toolbox {
    if (!this.box) throw new Error("The sandbox in Daytona hasn't started");
    return this.box;
  }

  readonly exec: Exec = async (cmd, args, opts = {}) => {
    const { lost, ...r } = await this.command([cmd, ...args], opts);
    return lost ? { ...r, stderr: `${r.stderr}\n(Some of the output was lost.)\n` } : r;
  };

  private async command(
    argv: readonly string[],
    opts: ExecOptions = {},
  ): Promise<ExecResult & { lost: boolean }> {
    const box = this.toolbox;
    const { id } = await box.start(argv, `${PREFIX}${randomUUID()}`, opts.timeoutMs);
    const log = opts.logFile ? createWriteStream(opts.logFile, { flags: "a" }) : undefined;
    const text = { stdout: "", stderr: "" };
    const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
    const lines = byLine((line) => opts.onLine?.(line));
    let lost = false;
    try {
      let cursor: string | undefined;
      let wait = 250;
      for (;;) {
        let page: LogPage;
        try {
          page = await box.logs(id, cursor);
        } catch (err) {
          // It printed more than Daytona keeps since Ash last looked: go on with what is left.
          if (!(err instanceof HostError && err.status === 409 && cursor)) throw err;
          cursor = undefined;
          lost = true;
          continue;
        }
        if (page.truncatedHead) lost = true;
        for (const f of page.frames) {
          const channel = f.channel === "stderr" ? "stderr" : "stdout";
          const data = Buffer.from(f.data, "base64");
          const piece = decoders[channel].write(data);
          text[channel] += piece;
          if (channel === "stdout") lines(piece);
          log?.write(data);
          if (opts.echo) process[channel].write(data);
        }
        cursor = page.nextCursor;
        if (page.eof) break;
        wait = page.frames.length ? 250 : Math.min(wait * 2, 3000);
        await box.wait(id, wait);
        await this.sleep(50);
      }
      lines("", true);
      const p = await box.process(id);
      return {
        code: p.exitCode ?? 1,
        ...text,
        timedOut: p.reason === "timed_out",
        lost,
      };
    } finally {
      log?.end();
    }
  }

  private place(folder: string): string {
    const known = this.places.get(folder);
    if (known) return known;
    // Without this machine's own path, which is nobody's business there.
    const place = `${ROOT}/${String(this.places.size)}-${basename(folder).replace(/[^\w.-]/g, "-")}`;
    this.places.set(folder, place);
    return place;
  }

  /** Where a path in a folder is there. */
  async has(folder: string, path: string): Promise<boolean> {
    return (await this.exec("test", ["-e", `${await this.send(folder)}/${path}`])).code === 0;
  }

  /** Writes a file in a folder there that only changes there. */
  async put(folder: string, path: string, text: string): Promise<void> {
    const from = await this.write(text);
    const script =
      'mkdir -p "$(dirname "$2")" && rm -rf "$2" && mv "$1" "$2" && chown "$3" "$(dirname "$2")" "$2"';
    const to = `${await this.send(folder)}/${path}`;
    await run(this.exec, "sh", ["-c", script, "sh", from, to, this.owner]);
  }

  private get owner(): string {
    return `${String(this.opts.owner.uid)}:${String(this.opts.owner.gid)}`;
  }

  async write(data: string | Buffer): Promise<string> {
    const path = `${ROOT}/file-${randomUUID()}`;
    await this.toolbox.upload(path, Buffer.from(data));
    return path;
  }

  async send(folder: string): Promise<string> {
    const there = this.place(folder);
    const before = this.sent.get(folder);
    if (before && [...this.opts.once, ...this.opts.apart].includes(folder)) return there;
    if (!before)
      await run(this.exec, "sh", [
        "-c",
        'mkdir -p "$1" && chown "$2" "$1"',
        "sh",
        there,
        this.owner,
      ]);
    if (this.opts.apart.includes(folder)) {
      this.sent.set(folder, new Map());
      return there;
    }
    const now = await listFolder(folder);
    const held = new Map(now.map((e) => [e.path, e]));
    const gone = [...(before ?? new Map<string, Entry>()).values()].filter(
      (e) => held.get(e.path)?.type !== e.type,
    );
    for (let i = 0; i < gone.length; i += 200) {
      const paths = gone.slice(i, i + 200).map((e) => `${there}/${e.path}`);
      await run(this.exec, "rm", ["-rf", "--", ...paths]);
    }
    const changed = now.filter((e) => before?.get(e.path)?.mark !== e.mark);
    if (changed.length) await this.upload(folder, changed, there);
    this.sent.set(folder, held);
    return there;
  }

  private async upload(folder: string, entries: readonly Entry[], there: string): Promise<void> {
    const parts: string[] = [];
    let waiting: Buffer[] = [];
    let size = 0;
    const flush = async (): Promise<void> => {
      if (!size) return;
      parts.push(await this.write(Buffer.concat(waiting)));
      waiting = [];
      size = 0;
    };
    const packed = Readable.from(pack(folder, entries, this.opts.owner));
    const zipped = createGzip();
    packed.on("error", (err) => zipped.destroy(err));
    for await (const chunk of packed.pipe(zipped) as AsyncIterable<Buffer>) {
      waiting.push(chunk);
      size += chunk.length;
      if (size >= PART) await flush();
    }
    await flush();
    const script = 'to="$1"; shift; cat "$@" | tar -xz -f - -C "$to" && rm -f "$@"';
    await run(this.exec, "sh", ["-c", script, "sh", there, ...parts]);
  }

  /**
   * Brings back the files in a folder. Each comes over by itself and is written
   * by Ash, so nothing a worker leaves there can become a link or a path here.
   */
  async fetch(folder: string): Promise<void> {
    if ([...this.opts.once, ...this.opts.apart].includes(folder)) return;
    const there = this.place(folder);
    const script = `cd "$1" && find . -type f -exec stat -c '%s %Y.%Z.%i %n' {} +`;
    const r = await this.command(["sh", "-c", script, "sh", there]);
    if (r.code !== 0 || r.lost)
      throw new Error(`Couldn't list what the sandbox left in ${basename(folder)}: ${r.stderr}`);
    const files = new Map<string, string>();
    for (const line of r.stdout.split("\n")) {
      const [, size, mark, path] = /^(\d+) (\S+) \.\/(.+)$/.exec(line) ?? [];
      if (size === undefined || mark === undefined || path === undefined) continue;
      if (path.split("/").some((p) => ["", ".", "..", ".git"].includes(p))) continue;
      if (Number(size) > MAX_FILE || files.size >= MAX_FILES) {
        this.opts.log(`Left ${basename(folder)}/${path} in the sandbox: there is too much to copy`);
        continue;
      }
      files.set(path, `${size} ${mark}`);
    }
    const folders = new Set<string>(["."]);
    for (const path of files.keys())
      for (let i = path.indexOf("/"); i > 0; i = path.indexOf("/", i + 1))
        folders.add(path.slice(0, i));
    for (const e of await listFolder(folder)) {
      const stays = e.type === "dir" ? folders.has(e.path) : e.type === "file" && files.has(e.path);
      if (!stays) await rm(join(folder, e.path), { recursive: true, force: true });
    }
    const seen = this.seen.get(folder);
    const wanted = [...files].filter(([path, mark]) => seen?.get(path) !== mark);
    const next = async (): Promise<void> => {
      for (let f = wanted.shift(); f; f = wanted.shift()) {
        const [path] = f;
        const data = await this.toolbox.download(`${there}/${path}`).catch((err: unknown) => {
          // Something there took it away in the meantime.
          if (isGone(err)) return undefined;
          throw err;
        });
        if (data) await writeInside(folder, path, data);
      }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, next));
    this.seen.set(folder, files);
    this.sent.set(folder, new Map((await listFolder(folder)).map((e) => [e.path, e])));
  }

  /**
   * Stores secrets in Daytona and gives the machine a stand-in for each, in
   * its environment. Daytona's proxy puts the value in on the way to the
   * secret's hosts, for which it opens all HTTPS that leaves the machine.
   * Returns the certificate that everything there has to trust from now on.
   */
  async giveSecrets(secrets: readonly HostedSecret[]): Promise<string> {
    const { sandbox } = this;
    if (!sandbox) throw new Error("The sandbox in Daytona hasn't started");
    const attach: { name: string; env: string }[] = [];
    for (const s of secrets) {
      const env = s.env.toLowerCase().replace(/_/g, "-");
      const name = `${PREFIX}${this.opts.run.slice(0, 80)}-${env}`;
      // Before it is stored, so that it is deleted even if Daytona's answer gets lost.
      this.secrets.push(name);
      const hosts = new Set(s.hosts.map((h) => h.replace(/:\d+$/, "")));
      await this.daytona.setSecret(name, s.value, [...hosts]);
      attach.push({ name, env: s.env });
    }
    await this.daytona.attach(sandbox.id, attach);
    await this.until("the sandbox to get its secrets", 2, async () => {
      const { status, error } = await this.daytona.attached(sandbox.id);
      if (status === "failed")
        throw new Error(`Daytona couldn't give the sandbox its secrets: ${error ?? "no reason"}`);
      return status === "applied";
    });
    const names = secrets.map((s) => s.env);
    const script = `test -s ${CA_FILE} && for n in "$@"; do printenv "$n" >/dev/null || exit 1; done`;
    await this.until("the sandbox's stand-ins for secrets", 2, async () => {
      return (await this.exec("sh", ["-c", script, "sh", ...names])).code === 0;
    });
    return (await this.toolbox.download(CA_FILE)).toString("utf8");
  }

  /** Deletes the machine and its secrets. Says so if it can't, and never throws. */
  async stop(): Promise<void> {
    const { sandbox } = this;
    const { log } = this.opts;
    if (sandbox) {
      try {
        await this.daytona.delete(sandbox.id);
        await this.until("the sandbox to be deleted", 2, async () => {
          const s = await this.daytona.waitFor(sandbox.id, "deleted").catch((err: unknown) => {
            if (isGone(err)) return undefined;
            throw err;
          });
          return !s || s.status === "deleted";
        });
        log(`Daytona: deleted sandbox ${sandbox.id}`);
      } catch (err) {
        log(
          `Daytona: couldn't make sure that sandbox ${sandbox.id} is deleted: ${messageOf(err)}. Check it at https://app.daytona.com. Daytona deletes it by itself after ${String(IDLE_S / 60)} minutes without use.`,
        );
      }
    }
    for (const name of this.secrets) {
      try {
        // Daytona can take a minute to see that the sandbox no longer uses it.
        await this.until(`the secret ${name} to be free`, 2, async () => {
          try {
            await this.daytona.deleteSecret(name);
            return true;
          } catch (err) {
            if (!(err instanceof HostError && err.status === 409)) throw err;
            await this.sleep(4000);
            return false;
          }
        });
      } catch (err) {
        log(
          `Daytona: couldn't delete the secret ${name}: ${messageOf(err)}. Delete it yourself, under Secrets at https://app.daytona.com.`,
        );
      }
    }
    this.secrets.length = 0;
  }
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
