import { repoPath, type GitHub, type RepoRef } from "../github/client.js";
import { getPull, isTicketBranch, type PullRequest } from "../github/pulls.js";
import {
  LABELS,
  blockedBy,
  hasOpenPullRequest,
  issuesWithLabel,
  parentIssue,
  refreshEpicTree,
  setLabels,
  type Issue,
} from "../github/issues.js";
import { branchName, type TicketRef } from "../naming.js";
import type { RunRecord } from "../run/run.js";
import type { Store } from "./store.js";

export interface DaemonOptions {
  gh: GitHub;
  store: Store;
  repos: readonly RepoRef[];
  /** Most runs at once, across every repository. */
  maxRuns: number;
  /** Runs one ticket by one phase. */
  runTicket: (ticket: TicketRef) => Promise<RunRecord>;
  /** Redraw every epic's tree after this many polls. */
  treeEvery?: number;
  now?: () => Date;
  log?: (line: string) => void;
}

export const ticketKey = (repo: RepoRef, n: number): string =>
  `${repo.owner}/${repo.name}#${String(n)}`;

export function parseTicketKey(key: string): TicketRef {
  const m = /^([^/]+)\/([^#]+)#(\d+)$/.exec(key);
  if (!m?.[1] || !m[2] || !m[3]) throw new Error(`bad ticket key ${key}`);
  return { owner: m[1], repo: m[2], number: Number(m[3]) };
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
  /**
   * When each ticket's last run finished. GitHub's label search can lag a few
   * seconds behind, so a run's own label changes aren't mistaken for stale ones.
   */
  private readonly finishedAt = new Map<string, number>();
  private polls = 0;
  private draining = false;

  constructor(private readonly opts: DaemonOptions) {
    this.now = opts.now ?? (() => new Date());
    this.log = opts.log ?? (() => undefined);
  }

  /** Call once at start: runs a previous process left running are marked abandoned. */
  recover(): string[] {
    const abandoned = this.opts.store.abandonRunning(this.now());
    for (const ticket of abandoned) {
      this.log(`${ticket}: was running when Ash last stopped; marked abandoned`);
    }
    return abandoned;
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

  /** One poll. Errors for one repository don't stop the others. */
  async poll(): Promise<void> {
    this.polls += 1;
    for (const repo of this.opts.repos) {
      try {
        if (!this.draining) await this.claimReleased(repo);
        await this.reconcile(repo);
        if (this.polls === 1 || this.polls % (this.opts.treeEvery ?? 10) === 0) {
          await this.redrawTrees(repo);
        }
      } catch (err) {
        this.log(
          `${repo.owner}/${repo.name}: poll failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (!this.draining) this.startQueued();
  }

  /**
   * Claims each open ticket labelled ash:go that is ready to work, and each
   * ticket whose open pull request has merge conflicts.
   */
  private async claimReleased(repo: RepoRef): Promise<void> {
    const released = await issuesWithLabel(this.opts.gh, repo, LABELS.go);
    const releasedKeys = new Set(released.map((i) => ticketKey(repo, i.number)));
    for (const key of await this.claimConflicted(repo)) releasedKeys.add(key);
    for (const issue of released) {
      const key = ticketKey(repo, issue.number);
      const reason = await this.whyNot(repo, issue);
      if (reason) {
        if (this.skipped.get(key) !== reason) this.log(`${key}: not starting: ${reason}`);
        this.skipped.set(key, reason);
        continue;
      }
      this.skipped.delete(key);
      if (this.opts.store.claim(key, this.now()) !== undefined) {
        this.log(`${key}: queued "${issue.title}"`);
      }
    }
    // A person took ash:go off a ticket that hadn't started yet: drop it from the queue.
    for (const run of this.opts.store.active()) {
      if (run.state !== "queued" || !run.ticket.startsWith(`${repo.owner}/${repo.name}#`)) continue;
      if (!releasedKeys.has(run.ticket)) {
        this.opts.store.cancel(run.id, this.now(), "ash:go was removed before it started");
        this.log(`${run.ticket}: dropped from the queue: ash:go was removed`);
      }
    }
  }

  /** Why a released ticket can't start now, or undefined if it can. */
  private async whyNot(repo: RepoRef, issue: Issue): Promise<string | undefined> {
    if (has(issue, LABELS.epic)) return "it is an epic; release its sub-issues instead";
    const blockers = (await blockedBy(this.opts.gh, repo, issue.number)).filter(
      (b) => b.state === "open",
    );
    if (blockers.length) {
      return `blocked by ${blockers.map((b) => `#${String(b.number)}`).join(", ")}`;
    }
    return undefined;
  }

  /**
   * Claims tickets whose pull request can't merge because of conflicts, once
   * per head commit, so a failed attempt isn't repeated until the branch moves.
   * Returns the keys of every ticket queued for a conflict.
   */
  private async claimConflicted(repo: RepoRef): Promise<string[]> {
    const keys: string[] = [];
    const inReview = await issuesWithLabel(this.opts.gh, repo, LABELS.review);
    const waiting = inReview.filter(
      (i) => !has(i, LABELS.go) && !has(i, LABELS.needsHuman) && !has(i, LABELS.running),
    );
    if (!waiting.length) return keys;
    const open = await this.opts.gh.list<PullRequest>(`${repoPath(repo)}/pulls?state=open`);
    for (const issue of waiting) {
      const key = ticketKey(repo, issue.number);
      if (this.settling(key)) continue;
      const listed = open.find((p) => isTicketBranch(p.head.ref, issue.number));
      if (!listed) continue;
      const pull = await getPull(this.opts.gh, repo, listed.number);
      if (pull.mergeable !== false) continue;
      keys.push(key);
      if (this.conflictTried.get(key) === pull.head.sha) continue;
      if (this.opts.store.claim(key, this.now()) !== undefined) {
        this.conflictTried.set(key, pull.head.sha);
        this.log(`${key}: queued: its pull request has merge conflicts`);
      }
    }
    return keys;
  }

  /** Starts queued runs while there is room under the cap. */
  private startQueued(): void {
    for (const run of this.opts.store.startUpTo(this.opts.maxRuns, this.now())) {
      const ticket = parseTicketKey(run.ticket);
      this.log(
        `${run.ticket}: starting (${String(this.inFlight.size + 1)} of at most ${String(this.opts.maxRuns)})`,
      );
      const work = this.execute(run.id, run.ticket, ticket).finally(() => {
        this.inFlight.delete(run.id);
      });
      this.inFlight.set(run.id, work);
    }
  }

  private async execute(id: number, key: string, ticket: TicketRef): Promise<void> {
    const repo = { owner: ticket.owner, name: ticket.repo };
    try {
      const record = await this.opts.runTicket(ticket);
      this.opts.store.finish(id, this.now(), {
        phase: record.phase,
        outcome: record.outcome,
        pullRequest: record.pullRequest,
        error: record.error,
        folder: record.folder,
      });
      this.log(`${key}: ${record.outcome}${record.pullRequest ? ` ${record.pullRequest}` : ""}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.opts.store.finish(id, this.now(), { outcome: "failed", error: message });
      this.log(`${key}: failed: ${message}`);
      // Never leave ash:go on a ticket that just failed, or the next poll starts it again.
      await setLabels(this.opts.gh, repo, ticket.number, { remove: [LABELS.go] }).catch(
        () => undefined,
      );
    }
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
  private async reconcile(repo: RepoRef): Promise<void> {
    const runningHere = new Set(
      this.opts.store
        .active()
        .filter((r) => r.state === "running")
        .map((r) => r.ticket),
    );
    for (const label of [LABELS.running, LABELS.planning]) {
      for (const issue of await issuesWithLabel(this.opts.gh, repo, label)) {
        const key = ticketKey(repo, issue.number);
        if (runningHere.has(key) || this.settling(key)) continue;
        await setLabels(this.opts.gh, repo, issue.number, { remove: [label] });
        this.log(`${key}: removed stale ${label}`);
      }
    }
    for (const issue of await issuesWithLabel(this.opts.gh, repo, LABELS.review)) {
      const branch = branchName(
        { owner: repo.owner, repo: repo.name, number: issue.number },
        issue.title,
      );
      if (await hasOpenPullRequest(this.opts.gh, repo, branch)) continue;
      await setLabels(this.opts.gh, repo, issue.number, {
        remove: [LABELS.review, LABELS.needsHuman],
      });
      this.log(
        `${ticketKey(repo, issue.number)}: its pull request was closed; removed ${LABELS.review}`,
      );
    }
    const finished = [LABELS.review, LABELS.needsHuman, LABELS.planReview, LABELS.go];
    for (const label of finished) {
      for (const issue of await issuesWithLabel(this.opts.gh, repo, label, "closed")) {
        await setLabels(this.opts.gh, repo, issue.number, { remove: finished });
        this.log(`${ticketKey(repo, issue.number)}: closed; removed Ash's labels`);
      }
    }
  }

  private async redrawTrees(repo: RepoRef): Promise<void> {
    for (const epic of await issuesWithLabel(this.opts.gh, repo, LABELS.epic)) {
      await refreshEpicTree(this.opts.gh, repo, epic.number);
    }
  }

  private async redrawTreeOf(repo: RepoRef, n: number): Promise<void> {
    try {
      const epic = await parentIssue(this.opts.gh, repo, n);
      if (epic) await refreshEpicTree(this.opts.gh, repo, epic.number);
    } catch (err) {
      this.log(`could not redraw the tree for #${String(n)}: ${String(err)}`);
    }
  }
}
