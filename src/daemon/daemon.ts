import { jobLinks, type CiJob } from "../hosts/ci.js";
import { refreshEpicTree } from "../hosts/epic.js";
import { LABELS } from "../hosts/labels.js";
import { showStep, type StatusNames } from "../hosts/status.js";
import { blockersOf, epicOf, whyWaiting } from "../hosts/links.js";
import {
  isTicketPull,
  ticketOfPull,
  type Comment,
  type Hosts,
  type Issue,
  type PullRequest,
} from "../hosts/types.js";
import { whyNotReleased } from "../hosts/trust.js";
import { RULES_BRANCH } from "../learn/rules.js";
import { learnKey, type TicketRef } from "../naming.js";
import type { AgentUsage } from "../agents/usage.js";
import type { RunSummary } from "../notify/notify.js";
import { cutOffComment, saidSince, stopComment } from "../run/phase.js";
import { ticketLabel, type RunRecord } from "../run/run.js";
import { CiWatch, type CiSettings } from "./ci.js";
import { clock, pauseFor, type Pause } from "./guard.js";
import { isTemporary } from "../util/retry.js";
import { MAX_CUT_OFFS, type LedgerRow, type Store } from "./store.js";

export interface DaemonOptions {
  store: Store;
  /** The projects to watch: each one's tracker and forge. */
  projects: readonly Hosts[];
  /** Most runs at once, across every repository. */
  maxRuns: number;
  /** Runs one ticket by one phase, saying what each agent used as it finishes. */
  runTicket: (
    ticket: TicketRef,
    hosts: Hosts,
    onUsage: (usage: AgentUsage) => void,
    attempt: Attempt,
  ) => Promise<RunRecord>;
  /** Learns from a pull request people have finished with. Unset means Ash never does. */
  learn?: DaemonOptions["runTicket"];
  /** Hold new tickets once this share of the weekly usage limit is spent. Unset means never. */
  pauseAt?: number | undefined;
  /** Also look for tickets waiting on a person, for the status page. */
  watchWaiting?: boolean;
  /** What a project calls its tracker's statuses, from its config. */
  statuses?: (project: Hosts) => Promise<StatusNames | undefined>;
  /** Whether a project wants its CI followed. Unset means Ash never reads it. */
  ci?: (project: Hosts) => Promise<CiSettings | undefined>;
  /** Tells people about something that happened outside a run. */
  notify?: (project: Hosts, what: RunSummary) => Promise<void>;
  /** Redraw every epic's tree after this many polls. */
  treeEvery?: number;
  now?: () => Date;
  log?: (line: string) => void;
}

/** Where a run stands among those of its ticket that were cut short. */
export interface Attempt {
  /** The one before was interrupted or cut off, so this one carries on from it. */
  carryOn: boolean;
  /** The ticket is run again by itself if this one is interrupted too. */
  comesBack: boolean;
}

/** Something Ash can't move on by itself, and what would. */
export interface Waiting {
  key: string;
  title: string;
  url: string;
  why: string;
}

/** What the control plane knows that the ledger doesn't. */
export interface DaemonStatus {
  /** When Ash last finished reading every project. */
  polledAt: Date | undefined;
  /** What went wrong in each project's last poll. */
  problems: string[];
  pause: Pause | undefined;
  stopping: boolean;
  /** Waiting for a person to read, answer or merge something. */
  waiting: Waiting[];
  /** Labelled ash:go, but not able to start yet. */
  held: Waiting[];
  /** Pull requests whose CI is running or has failed. */
  ci: Waiting[];
}

/** How often to look for tickets waiting on a person. It takes four requests a project. */
const LOOK_EVERY_MS = 55_000;

const aboutIssue = (i: Issue): { title: string; url: string } => ({
  title: i.title,
  url: i.html_url,
});

/** A ticket's key in the ledger: its project's code path and its number, `owner/name#12`. */
export const ticketKey = (hosts: Hosts, n: number): string => `${hosts.forge.path}#${String(n)}`;

/** Learning from a pull request, in the ledger: `owner/name!12`, so it never clashes with a ticket. */
export const pullKey = (hosts: Hosts, n: number): string => `${hosts.forge.path}!${String(n)}`;

/** How long after a pull request closes Ash learns from it. */
const LEARN_AFTER_MS = 10 * 60_000;

/** How long an interrupted ticket waits before each further run, in minutes. */
const CARRY_ON_AFTER = [5, 15, 30, 60, 120];

const isPullKey = (key: string): boolean => /!\d+$/.test(key);

/** Reads a ledger key. A pull request's comes back with the name its learning run goes by. */
export function parseTicketKey(key: string): TicketRef {
  // GitLab paths can have subgroups: the owner is everything before the last slash.
  const m = /^(.+)\/([^/#!]+)[#!](\d+)$/.exec(key);
  if (!m?.[1] || !m[2] || !m[3]) throw new Error(`bad ticket key ${key}`);
  const number = Number(m[3]);
  return {
    owner: m[1],
    repo: m[2],
    number,
    ...(isPullKey(key) ? { key: learnKey(number) } : {}),
  };
}

const has = (issue: Issue, label: string): boolean => issue.labels.some((l) => l.name === label);

/**
 * The control plane. Each poll it reads GitHub, claims tickets a person
 * released with `ash:go`, starts runs up to the cap, and tidies labels that no
 * longer match what is running. Everything here has one right answer, so none
 * of it is left to an agent.
 */
export class Daemon {
  private readonly now: () => Date;
  private readonly log: (line: string) => void;
  private readonly inFlight = new Map<number, Promise<void>>();
  /** Why a ticket was last skipped, so the reason is logged once, not every poll. */
  private readonly skipped = new Map<string, string>();
  /** The pull request head each conflict was last tried at, by ticket. */
  private readonly conflictTried = new Map<string, string>();
  private readonly ci: CiWatch | undefined;
  private readonly inCi = new Map<Hosts, Waiting[]>();
  /** The pull request head at which Ash last asked a person about CI, by ticket. */
  private readonly askedAboutCi = new Map<string, string>();
  /** Queued runs that a pull request needs, and no person asked for. */
  private readonly forPull = new Set<number>();
  /**
   * When each ticket's last run finished. GitHub's label search can lag a few
   * seconds behind, so a run's own label changes aren't mistaken for stale ones.
   */
  private readonly finishedAt = new Map<string, number>();
  /** The pause last logged, so it is logged once, not every poll. */
  private pause: Pause | undefined;
  /** Projects that may have tickets labelled ash:paused: all of them at first, after a restart. */
  private readonly mayHavePaused: Set<Hosts>;
  private readonly waiting = new Map<Hosts, { at: number; items: Waiting[] }>();
  private readonly held = new Map<Hosts, Waiting[]>();
  private readonly problems = new Map<Hosts, string>();
  private polledAt: Date | undefined;
  private polls = 0;
  private draining = false;

  constructor(private readonly opts: DaemonOptions) {
    this.now = opts.now ?? (() => new Date());
    this.log = opts.log ?? (() => undefined);
    this.mayHavePaused = new Set(opts.projects);
    this.ci = opts.ci && new CiWatch(opts.ci, () => this.now().getTime(), this.log);
  }

  /** CI somewhere has news, so the next poll reads it all again. */
  ciChanged(): void {
    this.ci?.lookAgain();
  }

  /** Call once at start: finds the runs that a previous process left running, for `poll` to carry on with. */
  recover(): string[] {
    const cut = this.opts.store.cutOffRunning(this.now());
    for (const key of cut) this.log(`${key}: was cut off when Ash last stopped`);
    return cut;
  }

  /** Stop claiming and starting work. Runs in progress carry on. */
  drain(): void {
    this.draining = true;
  }

  /** Resolves when every run in progress has finished. */
  async idle(): Promise<void> {
    while (this.inFlight.size) await Promise.all(this.inFlight.values());
  }

  get running(): number {
    return this.inFlight.size;
  }

  status(): DaemonStatus {
    // A ticket picked up since Ash last looked isn't waiting any more.
    const active = new Set(this.opts.store.active().map((r) => r.ticket));
    const idle = (items: Waiting[]): Waiting[] => items.filter((w) => !active.has(w.key));
    return {
      polledAt: this.polledAt,
      problems: [...this.problems.values(), ...(this.ci?.problems() ?? [])],
      pause: this.pause,
      stopping: this.draining,
      waiting: idle([...this.waiting.values()].flatMap((w) => w.items)),
      held: [
        ...idle([...this.held.values()].flat()),
        ...this.opts.store.interrupted().map((r) => ({
          key: r.ticket,
          title: r.title ?? r.ticket,
          url: r.url ?? "",
          why:
            r.outcome === "cut-off"
              ? "Cut off when Ash stopped. Ash carries on by itself as soon as it can reach the project"
              : `Interrupted: a code host or tracker didn't answer. Ash carries on by itself after ${clock(this.carriesOnAt(r))}`,
        })),
      ],
      ci: idle([...this.inCi.values()].flat()),
    };
  }

  /** One poll. Errors for one repository don't stop the others. */
  async poll(): Promise<void> {
    this.polls += 1;
    for (const repo of this.opts.projects) {
      try {
        if (!this.draining) await this.claimReleased(repo);
        await this.reconcile(repo);
        if (!this.draining) await this.claimFinishedPulls(repo);
        if (this.polls === 1 || this.polls % (this.opts.treeEvery ?? 10) === 0) {
          await this.redrawTrees(repo);
        }
        if (this.opts.watchWaiting) await this.lookForWaiting(repo);
        this.problems.delete(repo);
      } catch (err) {
        const problem = `${repo.forge.path}: poll failed: ${err instanceof Error ? err.message : String(err)}`;
        this.problems.set(repo, problem);
        this.log(problem);
      }
    }
    this.polledAt = this.now();
    if (this.draining) return;
    this.checkUsage();
    if (!this.pause) this.startQueued();
    for (const repo of this.opts.projects) {
      try {
        await this.labelPaused(repo);
      } catch (err) {
        this.log(
          `${repo.forge.path}: could not update ${LABELS.paused}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  /** The usage guard: holds queued tickets back while a usage limit is nearly spent. */
  private checkUsage(): void {
    const { store, pauseAt } = this.opts;
    const now = this.now();
    const pause = pauseAt === undefined ? undefined : pauseFor(store.limits(now), pauseAt, now);
    if (pause && pause.until.getTime() !== this.pause?.until.getTime()) {
      this.log(`Pausing new tickets until ${clock(pause.until)}: ${pause.why}`);
    } else if (!pause && this.pause) {
      this.log("The usage limit has reset: starting tickets again");
    }
    this.pause = pause;
  }

  /** While paused, labels a project's queued tickets, so people can see why they aren't moving. */
  private async labelPaused(repo: Hosts): Promise<void> {
    if (!this.pause && !this.mayHavePaused.has(repo)) return;
    const held = new Set(
      this.pause
        ? this.opts.store
            .active()
            .filter((r) => r.state === "queued" && r.ticket.startsWith(`${repo.forge.path}#`))
            .map((r) => parseTicketKey(r.ticket).number)
        : [],
    );
    const labelled = new Set(
      (await repo.tracker.issuesWithLabel(LABELS.paused)).map((i) => i.number),
    );
    const add = [...held].filter((n) => !labelled.has(n));
    if (add.length) {
      this.mayHavePaused.add(repo);
      await repo.tracker.ensureLabels();
    }
    for (const n of add) await repo.tracker.setLabels(n, { add: [LABELS.paused] });
    for (const n of labelled) {
      if (!held.has(n)) await repo.tracker.setLabels(n, { remove: [LABELS.paused] });
    }
    if (!held.size) this.mayHavePaused.delete(repo);
  }

  /**
   * Claims each open ticket labelled ash:go that is ready to work, and each
   * ticket whose open pull request has merge conflicts or failed CI.
   */
  private async claimReleased(repo: Hosts): Promise<void> {
    const released = await repo.tracker.issuesWithLabel(LABELS.go);
    const releasedKeys = new Set(released.map((i) => ticketKey(repo, i.number)));
    const interrupted = await this.carryOn(repo, releasedKeys);
    for (const key of await this.claimPulls(repo)) releasedKeys.add(key);
    const active = new Set(this.opts.store.active().map((r) => r.ticket));
    for (const issue of released) {
      const key = ticketKey(repo, issue.number);
      // Already queued or running: a run looks again as it starts, so don't ask every poll.
      if (active.has(key)) continue;
      const cut = interrupted.get(key);
      if (cut && !(await this.releasedSince(repo, issue.number, cut))) continue;
      if (this.skip(key, await this.whyNot(repo, issue))) continue;
      if (this.opts.store.claim(key, this.now(), aboutIssue(issue)) !== undefined) {
        this.log(`${key}: queued "${issue.title}"`);
        this.opts.store.forgetCiAttempts(key);
        this.askedAboutCi.delete(key);
      }
    }
    this.held.set(
      repo,
      released.flatMap((issue) => {
        const key = ticketKey(repo, issue.number);
        const why = active.has(key) || interrupted.has(key) ? undefined : this.skipped.get(key);
        return why ? [{ key, ...aboutIssue(issue), why }] : [];
      }),
    );
    // A person took ash:go off a ticket that hadn't started yet: drop it from the queue.
    for (const run of this.opts.store.active()) {
      if (run.state !== "queued" || !run.ticket.startsWith(`${repo.forge.path}#`)) continue;
      if (!releasedKeys.has(run.ticket) && !this.opts.store.setbacks(run.ticket).all) {
        const why = this.forPull.delete(run.id)
          ? "its pull request no longer needs it"
          : "ash:go was removed";
        this.opts.store.cancel(run.id, this.now(), `${why} before it started`);
        this.log(`${run.ticket}: dropped from the queue: ${why}`);
      }
    }
  }

  private carriesOnAt(run: LedgerRow): Date {
    const tries = this.opts.store.setbacks(run.ticket).interrupted;
    // Nothing to wait for when it was Ash that stopped: it is back.
    const minutes = run.outcome === "cut-off" ? 0 : (CARRY_ON_AFTER[tries - 1] ?? 0);
    return new Date(Date.parse(run.endedAt ?? run.queuedAt) + minutes * 60_000);
  }

  /** Queues tickets that were cut short and whose wait is over, and returns the rest, by key. */
  private async carryOn(
    repo: Hosts,
    released: ReadonlySet<string>,
  ): Promise<Map<string, LedgerRow>> {
    const waiting = new Map<string, LedgerRow>();
    for (const run of this.interruptedIn(repo)) {
      const { cutOff } = this.opts.store.setbacks(run.ticket);
      if (run.outcome === "cut-off" && cutOff >= MAX_CUT_OFFS) {
        await this.giveUp(repo, run, cutOff, released.has(run.ticket));
        continue;
      }
      if (this.carriesOnAt(run) > this.now()) {
        waiting.set(run.ticket, run);
        continue;
      }
      const about = run.title === null ? undefined : { title: run.title, url: run.url ?? "" };
      if (this.opts.store.claim(run.ticket, this.now(), about) !== undefined) {
        this.log(
          `${run.ticket}: queued: carrying on after it was ${run.outcome === "cut-off" ? "cut off" : "interrupted"}`,
        );
      }
    }
    return waiting;
  }

  /**
   * Hands a ticket to a person once Ash has been cut off in it too often: its own
   * run may be what stops Ash. Ash can be cut off in here as well.
   */
  private async giveUp(
    repo: Hosts,
    run: LedgerRow,
    times: number,
    labelled: boolean,
  ): Promise<void> {
    const { number } = parseTicketKey(run.ticket);
    const { tracker } = repo;
    const error = `Ash was cut off ${String(times)} times in a row while working on this`;
    let comment: Comment | undefined;
    try {
      const started = Date.parse(run.startedAt ?? run.queuedAt);
      // Someone may have seen it already, and want Ash to go on. A run takes ash:go off as it starts.
      const again =
        labelled &&
        (await tracker.history(number)).released.some((a) => Date.parse(a.at) > started);
      if (!again) {
        const body = cutOffComment(times);
        comment =
          saidSince(await tracker.listComments(number), body, Date.parse(run.endedAt ?? "")) ??
          (await tracker.addComment(number, body));
        await tracker.setLabels(number, {
          remove: [LABELS.go, LABELS.running, LABELS.planning],
          add: [LABELS.needsHuman],
        });
      }
    } catch (err) {
      if (isTemporary(err)) throw err;
      this.log(`${run.ticket}: could not say that it was cut off: ${String(err)}`);
    }
    this.opts.store.giveUp(run.id, error);
    this.log(`${run.ticket}: cut off ${String(times)} times in a row: not carrying on by itself`);
    if (!comment) return;
    await this.tell(repo, run.ticket, {
      ticket: ticketLabel(repo, number),
      title: run.title ?? run.ticket,
      outcome: "failed",
      pullRequest: run.pullRequest,
      comment: comment.html_url,
      error,
      stop: null,
    });
  }

  /** Tells people about something that happened outside a run, if they asked for that. */
  private async tell(repo: Hosts, key: string, what: RunSummary): Promise<void> {
    await this.opts.notify?.(repo, what).catch((err: unknown) => {
      this.log(`${key}: could not notify anyone: ${String(err)}`);
    });
  }

  private interruptedIn(repo: Hosts): LedgerRow[] {
    return this.opts.store.interrupted().filter((r) => r.ticket.startsWith(`${repo.forge.path}#`));
  }

  /** Whether a person added ash:go after a run was interrupted, so that Ash needn't wait. */
  private async releasedSince(repo: Hosts, n: number, run: LedgerRow): Promise<boolean> {
    const { released } = await repo.tracker.history(n);
    return released.some((a) => Date.parse(a.at) > Date.parse(run.endedAt ?? ""));
  }

  /** Finds what is waiting for a person: plans, questions, pull requests and proposed rules. */
  private async lookForWaiting(repo: Hosts): Promise<void> {
    const at = this.now().getTime();
    const last = this.waiting.get(repo);
    if (last && at - last.at < LOOK_EVERY_MS) return;
    const { tracker, forge } = repo;
    const [stopped, plans, inReview, open] = await Promise.all([
      tracker.issuesWithLabel(LABELS.needsHuman),
      tracker.issuesWithLabel(LABELS.planReview),
      tracker.issuesWithLabel(LABELS.review),
      forge.openPulls(),
    ]);
    const found = new Map<string, Waiting>();
    const add = (issues: readonly Issue[], why: string, link?: (i: Issue) => string): void => {
      for (const issue of issues) {
        const key = ticketKey(repo, issue.number);
        // With ash:go on it, a person has already had their say.
        if (has(issue, LABELS.go) || found.has(key)) continue;
        found.set(key, { key, title: issue.title, url: link?.(issue) ?? issue.html_url, why });
      }
    };
    add(stopped, `Ash stopped. Read its last comment, reply, then add ${LABELS.go}`);
    add(plans, `Read the plan, reply with any changes, then add ${LABELS.go}`);
    const pullOf = (i: Issue) => open.find((p) => isTicketPull(p, tracker.branchKey(i.number)));
    add(
      inReview.filter((i) => pullOf(i)),
      `Review the pull request: merge it, or comment on it and add ${LABELS.go} to the ticket`,
      (i) => pullOf(i)?.html_url ?? i.html_url,
    );
    const rules = open.find((p) => p.head.ref === RULES_BRANCH);
    if (rules) {
      const key = pullKey(repo, rules.number);
      const why = "Read the rules Ash proposes, then merge or close the pull request";
      found.set(key, { key, title: rules.title, url: rules.html_url, why });
    }
    this.waiting.set(repo, { at, items: [...found.values()] });
  }

  /** Logs why a ticket isn't starting, once for each reason. False when there is none. */
  private skip(key: string, reason: string | undefined): boolean {
    if (!reason) {
      this.skipped.delete(key);
      return false;
    }
    if (this.skipped.get(key) !== reason) this.log(`${key}: not starting: ${reason}`);
    this.skipped.set(key, reason);
    return true;
  }

  /** Why a released ticket can't start now, or undefined if it can. */
  private async whyNot(repo: Hosts, issue: Issue): Promise<string | undefined> {
    if (has(issue, LABELS.epic)) return "it is an epic; release its sub-issues instead";
    const notOurs = repo.tracker.whyNotOurs?.(issue);
    if (notOurs) return notOurs;
    const waiting = whyWaiting(await blockersOf(repo.tracker, issue, repo.elsewhere));
    if (waiting) return waiting;
    return whyNotReleased(await repo.tracker.history(issue.number), true);
  }

  /**
   * Claims tickets whose pull request can't merge because of conflicts, or
   * whose CI failed, once per head commit, so a failed attempt isn't repeated
   * until the branch moves. Returns the keys of every ticket queued for either.
   */
  private async claimPulls(repo: Hosts): Promise<string[]> {
    const keys: string[] = [];
    const inReview = await repo.tracker.issuesWithLabel(LABELS.review);
    const settings = inReview.length ? await this.ci?.settings(repo) : undefined;
    // Ash leaves a ticket that waits for a person alone, but the status page shows its CI.
    const ours = (i: Issue): boolean => !has(i, LABELS.go) && !has(i, LABELS.needsHuman);
    const waiting = inReview.filter(
      (i) => !has(i, LABELS.running) && (ours(i) || (settings && this.opts.watchWaiting)),
    );
    const shown: Waiting[] = [];
    this.inCi.set(repo, shown);
    if (!waiting.length) return keys;
    const interrupted = new Set(this.interruptedIn(repo).map((r) => r.ticket));
    const open = await repo.forge.openPulls();
    this.ci?.keepOnly(repo, open);
    for (const issue of waiting) {
      const key = ticketKey(repo, issue.number);
      if (this.settling(key) || interrupted.has(key)) continue;
      const branchKey = repo.tracker.branchKey(issue.number);
      const listed = open.find((p) => isTicketPull(p, branchKey));
      if (!listed) continue;
      const pull = ours(issue) ? await repo.forge.getPull(listed.number) : listed;
      if (ours(issue) && pull.mergeable === false) {
        keys.push(key);
        if (this.conflictTried.get(key) === pull.head.sha) continue;
        if (await this.changedSince(repo, issue)) continue;
        if (this.claimForPull(key, issue) !== undefined) {
          this.conflictTried.set(key, pull.head.sha);
          this.log(`${key}: queued: its pull request has merge conflicts`);
        }
        continue;
      }
      if (!settings) continue;
      const ci = await this.ci?.look(repo, pull);
      if (ci?.words) shown.push({ key, title: issue.title, url: listed.html_url, why: ci.words });
      if (!ours(issue)) continue;
      // While CI can't be read, a run that is queued for it stays.
      if (!ci || ci.act) keys.push(key);
      if (ci?.act) await this.claimFailing(repo, issue, pull, ci.failed, settings);
    }
    return keys;
  }

  /** Has the builder fix a pull request's CI, or asks a person once it has tried enough. */
  private async claimFailing(
    repo: Hosts,
    issue: Issue,
    pull: PullRequest,
    failed: readonly CiJob[],
    settings: CiSettings,
  ): Promise<void> {
    const { store } = this.opts;
    const key = ticketKey(repo, issue.number);
    const attempt = { ticket: key, pull: pull.number, sha: pull.head.sha };
    if (store.triedCi(attempt) || this.askedAboutCi.get(key) === pull.head.sha) return;
    if (await this.changedSince(repo, issue)) return;
    const tries = store.ciAttempts(attempt);
    if (tries >= settings.maxAttempts) {
      await this.askAboutCi(repo, issue, pull, failed, tries);
      return;
    }
    const run = this.claimForPull(key, issue);
    if (run === undefined) return;
    store.addCiAttempt(attempt, run);
    this.log(
      `${key}: queued: CI failed on its pull request (try ${String(tries + 1)} of ${String(settings.maxAttempts)})`,
    );
  }

  private claimForPull(key: string, issue: Issue): number | undefined {
    const run = this.opts.store.claim(key, this.now(), aboutIssue(issue));
    if (run !== undefined) this.forPull.add(run);
    return run;
  }

  /** Whether someone who can't write changed a ticket since a person released it. */
  private async changedSince(repo: Hosts, issue: Issue): Promise<boolean> {
    const history = await repo.tracker.history(issue.number);
    return this.skip(ticketKey(repo, issue.number), whyNotReleased(history, false));
  }

  /** Hands a pull request whose CI Ash couldn't fix to a person. */
  private async askAboutCi(
    repo: Hosts,
    issue: Issue,
    pull: PullRequest,
    failed: readonly CiJob[],
    tries: number,
  ): Promise<void> {
    const key = ticketKey(repo, issue.number);
    const stop = {
      kind: "CI" as const,
      text: `Ash has tried ${String(tries)} ${tries === 1 ? "time" : "times"} to fix the project's own CI on ${pull.html_url}, and it still fails:\n\n${jobLinks(
        failed,
      )
        .map((j) => `- ${j}`)
        .join("\n")}`,
    };
    const comment = await repo.tracker.addComment(issue.number, stopComment(stop, "build"));
    await repo.tracker.setLabels(issue.number, { add: [LABELS.needsHuman] });
    this.askedAboutCi.set(key, pull.head.sha);
    this.log(`${key}: CI still fails after ${String(tries)} tries: asked a person`);
    await this.tell(repo, key, {
      ticket: ticketLabel(repo, issue.number),
      title: issue.title,
      outcome: "stopped",
      pullRequest: pull.html_url,
      comment: comment.html_url,
      error: null,
      stop,
    });
  }

  /**
   * Queues learning from each of Ash's pull requests that people merged or
   * closed since Ash first watched the project, once each. It gives them a few
   * minutes first, because people often say why just after they close one.
   */
  private async claimFinishedPulls(repo: Hosts): Promise<void> {
    if (!this.opts.learn) return;
    const { store } = this.opts;
    const since = Date.parse(store.watchedSince(repo.forge.path, this.now()));
    for (const pull of await repo.forge.closedPulls()) {
      if (ticketOfPull(pull) === undefined) continue;
      const closedAt = Date.parse(pull.closed_at ?? "");
      if (!(closedAt >= since && closedAt <= this.now().getTime() - LEARN_AFTER_MS)) continue;
      const key = pullKey(repo, pull.number);
      if (store.hasRun(key)) continue;
      if (store.claim(key, this.now(), { title: pull.title, url: pull.html_url }) !== undefined) {
        this.log(
          `${key}: queued: it was ${pull.merged_at ? "merged" : "closed"}, so Ash checks what it can learn`,
        );
      }
    }
  }

  /** Starts queued runs while there is room under the cap. */
  private startQueued(): void {
    for (const run of this.opts.store.startUpTo(this.opts.maxRuns, this.now())) {
      const ticket = parseTicketKey(run.ticket);
      const hosts = this.opts.projects.find(
        (p) => p.forge.path === `${ticket.owner}/${ticket.repo}`,
      );
      if (!hosts) {
        this.opts.store.cancel(run.id, this.now(), "its project is no longer watched");
        continue;
      }
      this.forPull.delete(run.id);
      this.log(
        `${run.ticket}: starting (${String(this.inFlight.size + 1)} of at most ${String(this.opts.maxRuns)})`,
      );
      const work = this.execute(run.id, run.ticket, ticket, hosts).finally(() => {
        this.inFlight.delete(run.id);
      });
      this.inFlight.set(run.id, work);
    }
  }

  private async execute(id: number, key: string, ticket: TicketRef, repo: Hosts): Promise<void> {
    const { all, interrupted: tries } = this.opts.store.setbacks(key);
    const comesBack = !isPullKey(key) && tries < CARRY_ON_AFTER.length;
    try {
      const work = isPullKey(key) ? this.opts.learn : this.opts.runTicket;
      if (!work) throw new Error("learning from pull requests is off");
      const onUsage = (usage: AgentUsage): void => {
        this.opts.store.recordUsage(id, usage, this.now());
      };
      const record = await work(ticket, repo, onUsage, { carryOn: all > 0, comesBack });
      this.opts.store.finish(id, this.now(), {
        phase: record.phase,
        outcome: record.outcome,
        pullRequest: record.pullRequest,
        error: record.error,
        folder: record.folder,
      });
      // A run a person asked for fixes failed CI too, and mustn't be repeated for the same commit.
      if (record.ci) this.opts.store.addCiAttempt({ ticket: key, ...record.ci }, id);
      this.log(`${key}: ${record.outcome}${record.pullRequest ? ` ${record.pullRequest}` : ""}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (comesBack && isTemporary(err)) {
        this.opts.store.finish(id, this.now(), { outcome: "interrupted", error: message });
        this.finishedAt.set(key, this.now().getTime());
        this.log(`${key}: interrupted: ${message}`);
        this.log(
          `${key}: Ash carries on by itself in ${String(CARRY_ON_AFTER[tries] ?? 0)} minutes`,
        );
        return;
      }
      this.opts.store.finish(id, this.now(), { outcome: "failed", error: message });
      this.log(`${key}: failed: ${message}`);
      if (isPullKey(key)) {
        this.log(`${key}: to try again: ash learn <project> ${String(ticket.number)}`);
        return;
      }
      // Never leave ash:go on a ticket that just failed, or the next poll starts it again.
      // A run that was cut short also left its working label.
      const remove = [LABELS.go, ...(all ? [LABELS.running, LABELS.planning] : [])];
      await repo.tracker.setLabels(ticket.number, { remove }).catch(() => undefined);
    }
    if (isPullKey(key)) return;
    this.finishedAt.set(key, this.now().getTime());
    await this.redrawTreeOf(repo, ticket.number);
  }

  private settling(key: string): boolean {
    const at = this.finishedAt.get(key);
    return at !== undefined && this.now().getTime() - at < 60_000;
  }

  /**
   * Makes labels match reality: no "working" label without a run, no
   * "PR open" label without an open pull request, nothing left on closed tickets.
   */
  private async reconcile(repo: Hosts): Promise<void> {
    const runningHere = new Set(
      this.opts.store
        .active()
        .filter((r) => r.state === "running" || this.opts.store.setbacks(r.ticket).all > 0)
        .concat(this.opts.store.interrupted())
        .map((r) => r.ticket),
    );
    for (const label of [LABELS.running, LABELS.planning]) {
      for (const issue of await repo.tracker.issuesWithLabel(label)) {
        const key = ticketKey(repo, issue.number);
        if (runningHere.has(key) || this.settling(key)) continue;
        await repo.tracker.setLabels(issue.number, { remove: [label] });
        this.log(`${key}: removed stale ${label}`);
      }
    }
    const inReview = await repo.tracker.issuesWithLabel(LABELS.review);
    const open = inReview.length ? await repo.forge.openPulls() : [];
    for (const issue of inReview) {
      const branchKey = repo.tracker.branchKey(issue.number);
      if (open.some((p) => isTicketPull(p, branchKey))) continue;
      // Before the label goes, so that a failure here is put right by the next poll.
      if (issue.state === "open" && repo.tracker.finish) {
        const last = await this.lastPull(repo, issue.number);
        if (last?.merged_at) {
          await repo.tracker.finish(issue.number);
          issue.state = "closed";
          this.log(`${ticketKey(repo, issue.number)}: done: its pull request was merged`);
        }
      }
      await repo.tracker.setLabels(issue.number, {
        remove: [LABELS.review, LABELS.needsHuman],
      });
      this.log(
        `${ticketKey(repo, issue.number)}: its pull request was closed; removed ${LABELS.review}`,
      );
      if (issue.state === "open") await this.leaveReview(repo, issue.number);
    }
    const finished = [LABELS.review, LABELS.needsHuman, LABELS.planReview, LABELS.go];
    for (const label of finished) {
      for (const issue of await repo.tracker.issuesWithLabel(label, "closed")) {
        await repo.tracker.setLabels(issue.number, { remove: [...finished, LABELS.paused] });
        this.log(`${ticketKey(repo, issue.number)}: closed; removed Ash's labels`);
      }
    }
  }

  /** A ticket's pull request that was closed last, merged or not. */
  private async lastPull(repo: Hosts, n: number): Promise<PullRequest | undefined> {
    const branchKey = repo.tracker.branchKey(n);
    return (await repo.forge.closedPulls())
      .filter((p) => isTicketPull(p, branchKey))
      .sort((a, b) => (a.closed_at ?? "").localeCompare(b.closed_at ?? ""))
      .at(-1);
  }

  /** A ticket isn't in review once its pull request is closed, unless that was merged. */
  private async leaveReview(repo: Hosts, n: number): Promise<void> {
    const log = (line: string): void => {
      this.log(`${repo.forge.path}: ${line}`);
    };
    try {
      const last = await this.lastPull(repo, n);
      if (!last || last.merged_at) return;
      await showStep(repo.tracker, n, "reopened", await this.opts.statuses?.(repo), log);
    } catch (err) {
      log(`could not update the status of ${repo.tracker.ticketName(n)}: ${String(err)}`);
    }
  }

  private async redrawTrees(repo: Hosts): Promise<void> {
    for (const epic of await repo.tracker.issuesWithLabel(LABELS.epic)) {
      await refreshEpicTree(repo.tracker, epic.number, repo.elsewhere);
    }
  }

  private async redrawTreeOf(repo: Hosts, n: number): Promise<void> {
    try {
      const issue = await repo.tracker.getIssue(n);
      const epic = await epicOf(repo.tracker, issue, repo.elsewhere);
      if (epic) await refreshEpicTree(epic.tracker, epic.issue.number, repo.elsewhere);
    } catch (err) {
      this.log(`could not redraw the tree for ${repo.tracker.ticketName(n)}: ${String(err)}`);
    }
  }
}
