import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { exec, run, type Exec } from "../src/util/exec.js";

interface Box {
  id: string;
  status: string;
  labels: Record<string, string>;
  /** Names of its secrets, by the variable that holds the stand-in. */
  secrets: Map<string, string>;
}
interface Running {
  id: string;
  tag: string;
  done: boolean;
  exitCode: number | null;
  frames: { channel: string; cursor: string; data: string }[];
}

const TOOLBOX = "https://toolbox.test/sandboxes";

/** A real machine for a sandbox's commands and files, in place of a folder here. */
export interface Machine {
  exec: Exec;
  write: (path: string, data: Buffer) => Promise<void>;
  read: (path: string) => Promise<Buffer | undefined>;
  /** The certificate that Daytona puts there along with secrets. */
  ca: string;
}

/** A running container as the machine: `docker:dind`, which is also what Ash asks Daytona for. */
export function containerAsMachine(name: string, scratch: string, ca: string): Machine {
  const at = (path: string): string => `${name}:${path}`;
  const file = join(scratch, "passing");
  return {
    ca,
    exec: (cmd, args, opts) => {
      const env = Object.entries(opts?.env ?? {}).filter(([k]) => k !== "PATH");
      const flags = env.flatMap(([k, v]) => ["--env", `${k}=${v ?? ""}`]);
      return exec("docker", ["exec", ...flags, name, cmd, ...args]);
    },
    write: async (path, data) => {
      await exec("docker", ["exec", name, "mkdir", "-p", dirname(path)]);
      const from = `${file}-${randomUUID()}`;
      await writeFile(from, data);
      await run(exec, "docker", ["cp", "--quiet", from, at(path)]);
    },
    read: async (path) => {
      const to = `${file}-${randomUUID()}`;
      const r = await exec("docker", ["cp", "--quiet", at(path), to]);
      return r.code === 0 ? readFile(to) : undefined;
    },
  };
}

/**
 * Stands in for Daytona: answers as its API and a sandbox's do, and runs a
 * sandbox's commands on this machine, in a folder of their own. `docker` is
 * what runs its `docker` commands, with the paths and environment they have there.
 */
export class FakeDaytona {
  readonly boxes: Box[] = [];
  readonly secrets = new Map<string, { value: string; domains: string[]; updated_at: string }>();
  /** Every request, as `METHOD /path body`. */
  readonly calls: string[] = [];
  readonly permissions = [
    "write:sandboxes",
    "delete:sandboxes",
    "write:images",
    "write:secrets",
    "delete:secrets",
  ];
  /** Answers a request in Daytona's place: a status, or "lost" for an answer that never comes. */
  fault: (call: string) => number | "lost" | undefined = () => undefined;
  /** Forgets each process's output but the last frame, as Daytona does with long ones. */
  forgetful = false;
  private readonly running: Running[] = [];
  private n = 0;

  constructor(
    readonly root: string,
    private readonly docker: Exec,
    private readonly machine?: Machine,
  ) {}

  /** A path in the sandbox, on this machine. */
  readonly local = (text: string): string =>
    this.machine
      ? text
      : text.replace(/(?<![\w.-])\/(srv\/ash|etc\/rlp)(?![\w-])/g, `${this.root}/$1`);

  readonly fetch: typeof fetch = async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init.method ?? "GET";
    const upload = init.body instanceof FormData ? init.body : undefined;
    const body = typeof init.body === "string" ? init.body : "";
    const call = `${method} ${url.pathname}${url.search} ${body}`.trim();
    this.calls.push(call);
    const auth = new Headers(init.headers).get("authorization");
    const fault = this.fault(call);
    if (typeof fault === "number") return answer(fault, { code: "X", message: "No, thank you" });
    const res = url.href.startsWith(TOOLBOX)
      ? auth === "Bearer box-token"
        ? await this.toolbox(method, url, body, upload)
        : answer(401, { message: "wrong token" })
      : url.origin === "https://api.daytona.com" && auth === "Bearer key"
        ? await this.api(method, url, body)
        : answer(401, { message: "wrong key" });
    if (fault === "lost") throw Object.assign(new Error("reset"), { code: "ECONNRESET" });
    return res;
  };

  private async api(method: string, url: URL, text: string): Promise<Response> {
    const body = (text ? JSON.parse(text) : {}) as Record<string, unknown>;
    const [kind = "", id = "", what] = url.pathname.slice(1).split("/");
    if (kind === "api-keys") return answer(200, { project_permissions: this.permissions });
    if (kind === "images") {
      if (body.name) return answer(400, { message: "a named image would stay" });
      return answer(200, { id: "img_1", status: method === "POST" ? "building" : "ready" });
    }
    if (kind === "secrets") return this.secret(method, id, body, url);
    if (method === "POST" && !id) {
      const box: Box = {
        id: `box-${String((this.n += 1))}`,
        status: "booting",
        labels: body.labels as Record<string, string>,
        secrets: new Map(),
      };
      this.boxes.push(box);
      return answer(202, this.show(box));
    }
    if (id === "search") {
      const labels = JSON.parse(url.searchParams.get("labels") ?? "{}") as Record<string, string>;
      const fits = (b: Box): boolean => Object.entries(labels).every(([k, v]) => b.labels[k] === v);
      return answer(200, { sandboxes: this.boxes.filter(fits).map((b) => this.show(b)) });
    }
    const box = this.boxes.find((b) => b.id === id);
    if (!box) return answer(404, { message: "no such sandbox" });
    if (what === "access-token") return answer(200, { access_token: "box-token" });
    if (what === "secrets") {
      if (method === "GET") return answer(200, { status: "applied" }, { etag: '"1"' });
      for (const s of body.secrets as { name: string; env: string }[]) {
        if (!this.secrets.has(s.name)) return answer(400, { message: "unknown secret" });
        box.secrets.set(s.env, s.name);
      }
      await this.write("/etc/rlp/ca.pem", Buffer.from(this.machine?.ca ?? "DAYTONA-CA\n"));
      return answer(202, { status: "pending" });
    }
    if (method === "DELETE") box.status = "deleted";
    else if (box.status === "booting") box.status = "running";
    return answer(200, this.show(box));
  }

  private show(b: Box): object {
    return { id: b.id, status: b.status, labels: b.labels, toolbox_proxy_url: TOOLBOX };
  }

  private secret(method: string, name: string, body: Record<string, unknown>, url: URL): Response {
    if (!name) return answer(410, { message: "use GET /secrets/search" });
    if (name === "search") {
      // One at a time, as if there were many pages.
      const all = [...this.secrets]
        .map(([n, s]) => ({ name: n, updated_at: s.updated_at }))
        .filter((s) => s.name.startsWith(url.searchParams.get("name_prefix") ?? ""));
      const at = Number(url.searchParams.get("cursor") ?? 0);
      const next_cursor = at + 1 < all.length ? String(at + 1) : null;
      return answer(200, { secrets: all.slice(at, at + 1), next_cursor });
    }
    if (method === "PUT") {
      const domains = body.allowed_domains as string[];
      if (domains.some((d) => d.includes(":"))) return answer(400, { message: "no ports" });
      this.secrets.set(name, {
        value: body.value as string,
        domains,
        updated_at: new Date().toISOString(),
      });
      return answer(200, {});
    }
    if (this.boxes.some((b) => b.status !== "deleted" && [...b.secrets.values()].includes(name)))
      return answer(409, { message: "still in use" });
    return answer(this.secrets.delete(name) ? 204 : 404, { message: "no such secret" });
  }

  private async write(path: string, data: Buffer): Promise<void> {
    if (this.machine) return this.machine.write(path, data);
    await mkdir(dirname(this.local(path)), { recursive: true });
    await writeFile(this.local(path), data);
  }

  private read(path: string): Promise<Buffer | undefined> {
    if (this.machine) return this.machine.read(path);
    return readFile(this.local(path)).catch(() => undefined);
  }

  private async toolbox(
    method: string,
    url: URL,
    text: string,
    upload: FormData | undefined,
  ): Promise<Response> {
    const [box = "", kind = "", id = "", what] = url.pathname
      .slice(new URL(TOOLBOX).pathname.length + 1)
      .split("/");
    const sandbox = this.boxes.find((b) => b.id === box && b.status === "running");
    if (!sandbox) return answer(404, { message: "the sandbox isn't running" });
    const path = url.searchParams.get("path") ?? "";
    if (kind === "files" && upload) {
      const file = upload.get("file") as Blob;
      await this.write(path, Buffer.from(await file.arrayBuffer()));
      return answer(200, {});
    }
    if (kind === "files") {
      const data = await this.read(path);
      return data ? new Response(new Uint8Array(data)) : answer(404, { message: "no such file" });
    }
    if (method === "POST") {
      const body = JSON.parse(text) as { argv: string[]; tag: string };
      const p: Running = {
        id: `p-${String((this.n += 1))}`,
        tag: body.tag,
        done: false,
        exitCode: null,
        frames: [],
      };
      this.running.push(p);
      void this.start(p, body.argv, sandbox);
      return answer(201, this.process(p));
    }
    if (!id) {
      const tag = url.searchParams.get("tag");
      return answer(200, { items: this.running.filter((p) => p.tag === tag).map(this.process) });
    }
    const p = this.running.find((x) => x.id === id);
    if (!p) return answer(404, { message: "no such process" });
    if (what === "wait") {
      const end = Date.now() + Number(url.searchParams.get("timeoutMs"));
      while (!p.done && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
      return answer(200, { exitCode: p.exitCode });
    }
    if (what === "logs") {
      const from = Number(url.searchParams.get("cursor") ?? 0);
      const first = this.forgetful && p.done ? Math.max(0, p.frames.length - 1) : 0;
      if (url.searchParams.has("cursor") && from < first)
        return answer(409, { code: "CURSOR_EXPIRED", message: "that is gone" });
      const frames = p.frames.slice(Math.max(from, first));
      const nextCursor = String(Math.max(from, first) + frames.length);
      return answer(200, { eof: p.done, nextCursor, frames, truncatedHead: first > from });
    }
    return answer(200, this.process(p));
  }

  private readonly process = (p: Running): object => ({
    id: p.id,
    state: p.done ? "terminal" : "running",
    exitCode: p.exitCode,
    reason: p.done ? "exited" : null,
  });

  private async start(p: Running, argv: readonly string[], box: Box): Promise<void> {
    const [cmd = "", ...args] = argv.map(this.local);
    const env = {
      PATH: process.env.PATH,
      ...Object.fromEntries([...box.secrets.keys()].map((k) => [k, `stand-in-for-${k}`])),
    };
    const r = await (this.machine?.exec ?? (cmd === "docker" ? this.docker : exec))(cmd, args, {
      env,
    }).catch((err: unknown) => ({ code: 127, stdout: "", stderr: String(err) }));
    for (const channel of ["stdout", "stderr"] as const) {
      // In pieces that split characters, as they can come.
      const data = Buffer.from(r[channel]);
      for (let i = 0; i < data.length; i += 65_537) {
        const piece = data.subarray(i, i + 65_537).toString("base64");
        p.frames.push({ channel, cursor: String(p.frames.length), data: piece });
      }
    }
    p.exitCode = r.code;
    p.done = true;
  }
}

function answer(status: number, body: object, headers: Record<string, string> = {}): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), { status, headers });
}
