/**
 * What a run has finished, kept in its folder as it goes. If the code host
 * can't be reached, or Ash itself is cut off, the next run of the ticket goes
 * the same way through the workflow, but takes each finished step's result from
 * here instead of doing it again. Workers can't see the file.
 */

import { createHash } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { CiFailure } from "../hosts/ci.js";
import type { Comment } from "../hosts/types.js";
import type { AgentRunRecord } from "./run.js";

const VERSION = 1;

/** A cloud session that was started, but whose results Ash hasn't read yet. */
export interface WaitingSession {
  step: string;
  /** The step's number, which the next one's follows. */
  n: number;
  url: string;
  startedAt: number;
  results: string;
  work: string;
}

/** One finished step, and what the steps after it need. */
export interface Step {
  label: string;
  /** What the step came to, as JSON can hold it. */
  value?: unknown;
  /** The workspace's commit after the step, and the text files in its output folder. */
  head?: string;
  out?: Record<string, string>;
  agents?: AgentRunRecord[];
  /** The agent's session, for a later step that resumes it. */
  session?: string;
  /** Ash took back what the agent changed. */
  discarded?: boolean;
  /** People can see its result on the code host or tracker. */
  public?: boolean;
  /** It isn't finished: its cloud session may still be working. */
  waiting?: WaitingSession;
}

/**
 * A step that has begun, noted before anything comes of it. It is only found
 * in the file if Ash was cut off in the middle of the step: then nobody knows
 * how far it got.
 */
export interface Begun {
  label: string;
  /** How many steps were finished before it. */
  after: number;
  /** When it began, in milliseconds. */
  at: number;
  /** People may see its result on the code host or tracker. */
  public?: boolean;
  /** What it comes to, where that is known beforehand, such as the commit it pushes. */
  value?: unknown;
}

/** A failure that the ticket may not say yet. */
export interface Failed {
  error: string;
  at: number;
}

/** What the work was started from. */
export interface Start {
  phase: "plan" | "build" | "respond";
  branch: string;
  /** Stands for everything that would make the finished work out of date if it changed. */
  basis: string;
  plan?: Comment;
  feedback: string;
  answers: string;
  pullFeedback: string;
  /** What failed in the project's own CI, if the work is to fix that. */
  ci?: CiFailure;
  /** The open pull request, and its latest commit when the work started. */
  pull?: { number: number; head: string };
}

export interface Kept extends Start {
  version: number;
  /** The base's commit and the one the work started from, once the workspace is set up. */
  base: string;
  start: string;
  steps: Step[];
  begun?: Begun;
  failed?: Failed;
  /** For cloud runs: every branch made for sessions, to delete in the end. */
  branches?: string[];
}

export const basisOf = (...parts: unknown[]): string =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");

/** Whether any of it can be seen on the code host or tracker, so it has to be finished as it was. */
export const isPublic = (kept: Kept): boolean =>
  kept.begun?.public === true || kept.steps.some((s) => s.public);

/** Where the pull request's branch may be: where it started, or where the kept work pushed it. */
export const pushedTo = (kept: Kept): unknown =>
  [...kept.steps, kept.begun].find((s) => s?.label === "push")?.value ?? kept.pull?.head;

const fileIn = (folder: string): string => join(folder, "progress.json");

export class Progress {
  private at = 0;
  /** The step an earlier run was cut off in. */
  private readonly cut: Begun | undefined;

  private constructor(
    private readonly folder: string | undefined,
    readonly kept: Kept,
    /** The run carries on from an earlier one's steps. */
    readonly resumed: boolean,
  ) {
    this.cut = kept.begun;
  }

  /** What an earlier run in this folder left, or undefined. */
  static async read(folder: string): Promise<Kept | undefined> {
    try {
      const kept = JSON.parse(await readFile(fileIn(folder), "utf8")) as Kept;
      return kept.version === VERSION ? kept : undefined;
    } catch {
      return undefined;
    }
  }

  static resume(folder: string, kept: Kept): Progress {
    const p = new Progress(folder, { ...kept }, true);
    // What failed then is behind this run.
    delete p.kept.failed;
    return p;
  }

  /** Starts from the beginning. What an earlier run left is only looked at for its branches. */
  static async start(folder: string, start: Start, left?: Kept): Promise<Progress> {
    const p = new Progress(
      folder,
      {
        ...start,
        version: VERSION,
        base: "",
        start: "",
        steps: [],
        ...(left?.branches ? { branches: left.branches } : {}),
      },
      false,
    );
    await p.write();
    return p;
  }

  /** For work that isn't kept: it always starts from the beginning. */
  static none(): Progress {
    const start: Start = {
      phase: "build",
      branch: "",
      basis: "",
      feedback: "",
      answers: "",
      pullFeedback: "",
    };
    return new Progress(
      undefined,
      { ...start, version: VERSION, base: "", start: "", steps: [] },
      false,
    );
  }

  get keeps(): boolean {
    return this.folder !== undefined;
  }

  /** How many steps are behind the run, done or taken from an earlier one. */
  get done(): number {
    return this.at;
  }

  /** The session an earlier run was waiting for. It is always the last step. */
  get waiting(): WaitingSession | undefined {
    return this.kept.steps.at(-1)?.waiting;
  }

  async setUp(base: string, start: string): Promise<void> {
    Object.assign(this.kept, { base, start });
    await this.write();
  }

  /**
   * The next step's result, if an earlier run finished it. If the work has
   * taken another turn since, the rest of what was kept doesn't fit any more.
   */
  take(label: string): Step | undefined {
    const step = this.kept.steps[this.at];
    if (!step) return undefined;
    if (step.label !== label) {
      this.kept.steps.length = this.at;
      return undefined;
    }
    if (step.waiting) return undefined;
    this.at += 1;
    return step;
  }

  /** Notes that a step begins, for a later run to find if Ash is cut off before `add`. */
  async begin(step: Pick<Begun, "label" | "public" | "value">): Promise<void> {
    if (!this.keeps) return;
    this.kept.begun = { ...step, after: this.at, at: Date.now() };
    await this.write();
  }

  /** The step that is next, if an earlier run was cut off in the middle of it. */
  cutOffIn(label: string): Begun | undefined {
    return this.cut?.label === label && this.cut.after === this.at ? this.cut : undefined;
  }

  async add(step: Step): Promise<void> {
    if (!this.keeps) return;
    delete this.kept.begun;
    this.kept.steps.length = this.at;
    this.kept.steps.push(step);
    if (!step.waiting) this.at += 1;
    await this.write();
  }

  /** Forgets the session the run was waiting for, so that its step is done again. */
  async stopWaiting(): Promise<void> {
    if (!this.waiting) return;
    this.kept.steps.pop();
    await this.write();
  }

  /** Notes a branch before it is made. */
  async addBranches(...names: string[]): Promise<void> {
    this.kept.branches = [...new Set([...(this.kept.branches ?? []), ...names])];
    await this.write();
  }

  /**
   * The run failed, and Ash saw how, so no step is left in doubt. `failed` is
   * what the ticket has to be told, if Ash isn't about to try again by itself.
   */
  async stop(keep: boolean, failed?: Failed): Promise<void> {
    if (!keep) this.forget();
    delete this.kept.begun;
    if (failed) this.kept.failed = failed;
    await this.write();
  }

  /** The ticket has been told of the failure. */
  async told(): Promise<void> {
    delete this.kept.failed;
    await this.write();
  }

  private forget(): void {
    this.kept.steps.length = 0;
    this.at = 0;
  }

  async clear(): Promise<void> {
    this.forget();
    if (this.folder) await rm(fileIn(this.folder), { force: true });
  }

  private async write(): Promise<void> {
    if (!this.folder) return;
    await mkdir(this.folder, { recursive: true });
    const file = fileIn(this.folder);
    // On the disk before it takes the old one's place, so that a power cut leaves one or the other.
    const next = await open(`${file}.new`, "w");
    try {
      await next.writeFile(JSON.stringify(this.kept));
      await next.sync();
    } finally {
      await next.close();
    }
    await rename(`${file}.new`, file);
  }
}
