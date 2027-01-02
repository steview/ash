/**
 * Git for a run. Git on the workspace runs in a container, like everything
 * else that works on it, and commits come out as a bundle, into a repository
 * that only Ash writes to. Ash reads, scans and pushes from that one.
 *
 * Workers can write to the workspace's `.git` folder too, and git runs commands
 * that a repository's hooks and settings name. So once a worker has started,
 * Ash must never run git on this machine in the workspace.
 */

import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Docker } from "../docker/docker.js";
import { run, type Exec, type ExecResult } from "../util/exec.js";

const TRANSFER = "/ash/transfer";
const BUNDLE = "work.bundle";
/** Where Ash's own repository keeps the commit each finished step ended on. */
const STEPS = "refs/ash/steps/";
const TIMEOUT_MS = 10 * 60_000;

export interface WorkspaceOptions {
  /** The checkout that workers write to. */
  dir: string;
  /** The bare repository that only Ash writes to. */
  store: string;
  /** A folder that only the git containers and Ash use. */
  transfer: string;
  /**
   * Where git runs for the workspace. Left out when no worker runs on this
   * machine, as with cloud sessions: then nothing else can write to it.
   */
  container?: { docker: Docker; name: string; image: () => Promise<string> };
}

/** A full commit id. Anything else, such as an option for git, is an error. */
export function commitId(text: string): string {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(text)) {
    throw new Error(`Expected a commit id, not ${JSON.stringify(text.slice(0, 80))}`);
  }
  return text;
}

export class Workspace {
  /** Commits both repositories have, which needn't be brought over. */
  private known: string[] = [];
  private cleared = false;

  constructor(
    private readonly execFn: Exec,
    private readonly opts: WorkspaceOptions,
  ) {}

  /** The repository to read commits from: only Ash writes to it. */
  get store(): string {
    return this.opts.store;
  }

  /**
   * Makes Ash's own repository. `known` are commits it and the workspace both
   * start with. With `resume`, keeps the one an earlier run left, and gives the
   * workspace that run's commits. Only for before a worker starts.
   */
  async setUp(mirror: string, known: readonly string[], resume = false): Promise<void> {
    if (resume) {
      await this.unlock();
      const steps = `+${STEPS}*:${STEPS}*`;
      const fetch = ["fetch", "--quiet", "--no-tags", this.store, steps];
      await run(this.execFn, "git", ["-C", this.opts.dir, ...fetch]);
    } else {
      await rm(this.store, { recursive: true, force: true });
      // A step counts as finished once its commits are here, so they have to survive a power cut.
      const safe = ["--config", "core.fsync=all"];
      await run(this.execFn, "git", ["clone", "--quiet", "--bare", ...safe, mirror, this.store]);
    }
    this.known = [...new Set(known)];
  }

  /** Removes the locks of a git that was cut off in Ash's own repository. Nothing else uses it. */
  private async unlock(): Promise<void> {
    const refs = await readdir(join(this.store, "refs"), { recursive: true });
    const files = [...(await readdir(this.store)), ...refs.map((f) => join("refs", f))];
    for (const f of files) if (f.endsWith(".lock")) await rm(join(this.store, f), { force: true });
  }

  /** Runs git in the workspace, and returns how it ended. */
  async tryGit(...args: string[]): Promise<ExecResult> {
    const { container, dir, transfer } = this.opts;
    const env = { FILTER_BRANCH_SQUELCH_WARNING: "1" };
    if (!container) {
      return this.execFn("git", ["-C", dir, ...args], { env: { ...process.env, ...env } });
    }
    if (!this.cleared) await container.docker.remove(container.name);
    this.cleared = true;
    return container.docker.run(
      {
        name: container.name,
        image: await container.image(),
        network: "none",
        env,
        mounts: [
          { source: dir, target: "/workspace" },
          ...(args[0] === "bundle" ? [{ source: transfer, target: TRANSFER }] : []),
        ],
        workdir: "/workspace",
        // The project's hooks are for its people and agents: they mustn't stop Ash's own commits.
        command: ["git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args],
      },
      { timeoutMs: TIMEOUT_MS },
    );
  }

  /** Runs git in the workspace. Returns what it printed, or throws if it fails. */
  async git(...args: string[]): Promise<string> {
    const r = await this.tryGit(...args);
    if (r.code !== 0 || r.timedOut) {
      const detail = (r.stderr || r.stdout).trim().split("\n").slice(-20).join("\n");
      const how = r.timedOut ? "timed out" : `failed (exit ${String(r.code)})`;
      throw new Error(`git ${args.join(" ")} ${how}:\n${detail}`);
    }
    return r.stdout.trim();
  }

  async head(): Promise<string> {
    return commitId(await this.git("rev-parse", "HEAD"));
  }

  /** Runs git in Ash's own repository. */
  own(...args: string[]): Promise<string> {
    return run(this.execFn, "git", ["-C", this.store, ...args]);
  }

  tryOwn(...args: string[]): Promise<ExecResult> {
    return this.execFn("git", ["-C", this.store, ...args]);
  }

  /** Checks a commit out from Ash's own repository, to a folder that workers don't see. */
  async checkOut(commit: string, dir: string): Promise<void> {
    // An earlier run may have left one there, whose folder is gone.
    await this.own("worktree", "prune");
    await this.own("worktree", "add", "--quiet", "--detach", dir, commit);
  }

  /** Copies the current commit to Ash's own repository, for a later run to go back to. */
  async keep(step: number): Promise<string> {
    const head = await this.bring();
    await this.own("update-ref", `${STEPS}${String(step)}`, head);
    return head;
  }

  /** Puts the workspace at a commit that `keep` copied. */
  async goTo(head: string): Promise<void> {
    await this.git("reset", "--quiet", "--hard", commitId(head));
    await this.git("clean", "--quiet", "-fd");
  }

  private async has(commit: string): Promise<boolean> {
    return (await this.tryOwn("cat-file", "-e", `${commit}^{commit}`)).code === 0;
  }

  /** Copies the workspace's current commit to Ash's own repository, and returns its id. */
  async bring(): Promise<string> {
    const head = await this.head();
    if (await this.has(head)) return head;
    const { container, dir, transfer } = this.opts;
    let from = dir;
    if (container) {
      from = join(transfer, BUNDLE);
      await rm(from, { recursive: true, force: true });
      const known = this.known.map((c) => `^${c}`);
      await this.git("bundle", "create", `${TRANSFER}/${BUNDLE}`, "HEAD", ...known);
      if (!(await lstat(from)).isFile()) throw new Error("git left no bundle of the commits");
    }
    await this.own("fetch", "--quiet", "--no-tags", from, "+HEAD:refs/ash/work");
    await rm(join(transfer, BUNDLE), { force: true });
    if (!(await this.has(head))) throw new Error(`The commits up to ${head} didn't come over`);
    return head;
  }
}
