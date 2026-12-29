import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { NewRepo, RepoMaker } from "../src/hosts/types.js";
import type { PlanningDeps } from "../src/planning/suite.js";
import type { Prompter } from "../src/project/prompter.js";
import { exec, run, type Exec } from "../src/util/exec.js";
import { parseRun, runLocally } from "./fake-container.js";

/** Answers a wizard's questions in order. An answer can be a function that checks the question. */
export class Answers implements Prompter {
  readonly asked: string[] = [];
  readonly notes: string[] = [];
  constructor(private readonly queue: (string | (() => never))[]) {}

  private next(message: string): string {
    this.asked.push(message);
    const a = this.queue.shift();
    if (a === undefined) throw new Error(`nobody expected the question "${message}"`);
    return typeof a === "function" ? a() : a;
  }
  text = (message: string, opts?: { validate?: (v: string) => string | undefined }) => {
    const v = this.next(message);
    const problem = opts?.validate?.(v);
    return problem ? Promise.reject(new Error(problem)) : Promise.resolve(v);
  };
  confirm = (message: string) => Promise.resolve(this.next(message) === "yes");
  select = <T extends string>(message: string, choices: readonly { value: T }[]) => {
    const v = this.next(message);
    if (!choices.some((c) => c.value === v))
      return Promise.reject(new Error(`"${message}" has no choice ${v}`));
    return Promise.resolve(v as T);
  };
  secret(): Promise<string> {
    return Promise.reject(new Error("planning asks for no secret"));
  }
  note = (message: string, title = "") => {
    this.notes.push(`${title}\n${message}`);
  };
}

/** Code hosts made of folders, and a container runtime that runs the agent's command here. */
export class Bench {
  readonly said: string[] = [];
  readonly created: (NewRepo & { path: string })[] = [];
  /** Hosts each planning run let the agent reach. */
  readonly allowed: string[] = [];
  /** Why repositories can't be created, if they can't. */
  whyNot: string | undefined;
  agentRuns = 0;

  private constructor(readonly dir: string) {}

  static async make(): Promise<Bench> {
    return new Bench(await mkdtemp(join(tmpdir(), "ash-planning-")));
  }

  private origin(path: string): string {
    return join(this.dir, "origin", `${path}.git`);
  }

  /** Commits files to a repository, making it first if need be. Returns the commit. */
  async commit(path: string, files: Record<string, string>): Promise<string> {
    const origin = this.origin(path);
    const work = join(this.dir, "work", path);
    const git = (...args: string[]) =>
      run(exec, "git", ["-C", work, "-c", "user.name=A", "-c", "user.email=a@x", ...args]);
    if (!this.exists.has(path)) {
      this.exists.add(path);
      await run(exec, "git", ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
      await run(exec, "git", ["init", "--quiet", "--initial-branch=main", work]);
    }
    for (const [name, text] of Object.entries(files)) {
      await mkdir(dirname(join(work, name)), { recursive: true });
      await writeFile(join(work, name), text);
    }
    await git("add", "--all");
    await git("commit", "--quiet", "--message", "Change");
    await git("push", "--quiet", origin, "main");
    return git("rev-parse", "HEAD");
  }
  readonly exists = new Set<string>();

  private readonly runtime: Exec = async (cmd, args, opts) => {
    if (cmd !== "docker" && cmd !== "podman") return exec(cmd, args, opts);
    const ok = { code: 0, stdout: "", stderr: "", timedOut: false };
    const allow = args.find((a) => a.startsWith("ASH_EGRESS_ALLOW="));
    if (allow !== undefined) this.allowed.push(allow.slice("ASH_EGRESS_ALLOW=".length));
    const r = parseRun(args);
    if (!r?.name.endsWith("-agent")) return ok;
    this.agentRuns += 1;
    const role = r.env.find((e) => e.startsWith("ASH_ROLE="))?.slice("ASH_ROLE=".length) ?? "";
    return runLocally(r, opts, { ROLE: role, TURN: String(this.agentRuns) });
  };

  deps(script: string, ask?: Prompter): PlanningDeps {
    return {
      exec: this.runtime,
      env: { ASH_HOME: join(this.dir, "home") },
      say: (line) => this.said.push(line),
      ask,
      agentOverride: { provider: "script", script },
      connect: ({ forge, path }) => {
        const repo: RepoMaker = {
          exists: () => Promise.resolve(this.exists.has(path)),
          whyNot: () => Promise.resolve(this.whyNot),
          create: (r) => {
            this.created.push({ ...r, path });
            this.exists.add(path);
            return Promise.resolve(`https://example.test/${path}`);
          },
        };
        return Promise.resolve({
          forge: { kind: forge, path, cloneUrl: this.origin(path) },
          repo,
          exec: this.runtime,
        });
      },
    };
  }
}
