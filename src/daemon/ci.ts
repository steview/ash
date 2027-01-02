import { jobNames, readCi, type CiJob, type CiResult } from "../hosts/ci.js";
import type { Hosts, PullRequest } from "../hosts/types.js";
import { isTemporary } from "../util/retry.js";

/** How often to look at CI that is running, or a commit that is new. Each look is two or more requests. */
const SOON_MS = 55_000;
/** How often to look at CI that has finished, which changes only if someone runs it again. */
const SETTLED_MS = 5 * 60_000;
/** For how long a commit is new: CI can take a moment to start, and some jobs start others. */
const NEW_MS = 10 * 60_000;
/** How long a failure waits for the rest, or for the base's CI, before Ash acts on it. */
const PATIENCE_MS = 30 * 60_000;

/** What a project lets Ash do about CI, or undefined if it turned that off. */
export interface CiSettings {
  maxAttempts: number;
}

export interface CiView {
  /** Ash should have `failed` fixed. */
  act: boolean;
  failed: CiJob[];
  /** For the status page. Undefined when there is nothing to say: it passed, or there is none. */
  words: string | undefined;
}

interface Seen {
  sha: string;
  since: number;
  lookedAt: number;
  failingSince?: number;
  result?: CiResult;
}

/** Keeps an eye on the CI of pull requests, asking the code host no more often than it is worth. */
export class CiWatch {
  private readonly seen = new Map<string, Seen>();
  private readonly allowed = new Map<Hosts, { at: number; settings: CiSettings | undefined }>();
  private readonly trouble = new Map<Hosts, string>();

  constructor(
    private readonly read: (project: Hosts) => Promise<CiSettings | undefined>,
    private readonly now: () => number,
    private readonly log: (line: string) => void,
  ) {}

  /** What went wrong the last time each project's CI was read. */
  problems(): string[] {
    return [...this.trouble.values()];
  }

  /** Forgets how recently Ash looked, because something has changed. */
  lookAgain(): void {
    for (const s of this.seen.values()) s.lookedAt = 0;
  }

  async settings(project: Hosts): Promise<CiSettings | undefined> {
    const known = this.allowed.get(project);
    if (known && this.now() - known.at < SETTLED_MS) return known.settings;
    try {
      const settings = await this.read(project);
      this.allowed.set(project, { at: this.now(), settings });
      if (!settings) this.trouble.delete(project);
      return settings;
    } catch (err) {
      // Nothing else Ash does for the project has to wait for this.
      this.say(project, `could not read whether to follow its CI: ${words(err)}`);
      return known?.settings;
    }
  }

  /** What a pull request's CI says now, or undefined if it can't be read. */
  async look(project: Hosts, pull: PullRequest): Promise<CiView | undefined> {
    const now = this.now();
    const key = `${project.forge.path}!${String(pull.number)}`;
    let seen = this.seen.get(key);
    if (seen?.sha !== pull.head.sha) {
      seen = { sha: pull.head.sha, since: now, lookedAt: 0 };
      this.seen.set(key, seen);
    }
    const waits =
      seen.result?.running.length || seen.result?.undecided || now - seen.since < NEW_MS;
    if (now - seen.lookedAt >= (waits ? SOON_MS : SETTLED_MS)) {
      seen.lookedAt = now;
      try {
        seen.result = await readCi(project.forge, pull);
        this.trouble.delete(project);
      } catch (err) {
        delete seen.result;
        this.say(project, `could not read the project's CI: ${words(err)}`);
        // A sign-in that isn't allowed to won't be a minute from now.
        if (!isTemporary(err)) seen.since = 0;
      }
    }
    const { result } = seen;
    if (!result) return undefined;
    if (result.failed.length) seen.failingSince ??= now;
    else delete seen.failingSince;
    const patient = now - (seen.failingSince ?? now) < PATIENCE_MS;
    return view(result, patient, pull.base.ref);
  }

  /** Keeps a problem for the status page, and logs it once. */
  private say(project: Hosts, what: string): void {
    const line = `${project.forge.path}: ${what}`;
    if (this.trouble.get(project) !== line) this.log(line);
    this.trouble.set(project, line);
  }

  /** Forgets pull requests that are no longer open. */
  keepOnly(project: Hosts, open: readonly PullRequest[]): void {
    const keys = new Set(open.map((p) => `${project.forge.path}!${String(p.number)}`));
    for (const key of this.seen.keys()) {
      if (key.startsWith(`${project.forge.path}!`) && !keys.has(key)) this.seen.delete(key);
    }
  }
}

const words = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function view(r: CiResult, patient: boolean, base: string): CiView {
  const { failed, running, inherited } = r;
  const waits = patient && (running.length > 0 || r.undecided);
  const act = failed.length > 0 && !waits;
  const words = act
    ? `CI failed: ${jobNames(failed)}`
    : failed.length
      ? running.length
        ? `CI is still running, and has failed so far: ${jobNames(failed)}`
        : `CI failed: ${jobNames(failed)}. Ash is waiting to see whether ${base} fails it too`
      : running.length
        ? "CI is running"
        : inherited.length
          ? `CI failed, but ${base} fails the same: ${jobNames(inherited)}. Ash leaves that alone`
          : undefined;
  return { act, failed, words };
}
