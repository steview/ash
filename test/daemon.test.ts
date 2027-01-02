import { GitHubHost } from "../src/github/host.js";
import { describe, expect, it } from "vitest";
import {
  Daemon,
  parseTicketKey,
  ticketKey,
  type Attempt,
  type DaemonOptions,
} from "../src/daemon/daemon.js";
import { renderLedger } from "../src/daemon/ledger.js";
import { Store } from "../src/daemon/store.js";
import type { GitHub } from "../src/github/client.js";
import type { AgentUsage } from "../src/agents/usage.js";
import type { CiJob } from "../src/hosts/ci.js";
import type { Comment } from "../src/hosts/types.js";
import type { RunSummary } from "../src/notify/notify.js";
import type { RunRecord } from "../src/run/run.js";
import { HostError } from "../src/util/retry.js";
import { KeyedMutex } from "../src/util/mutex.js";

const t0 = new Date("2026-12-19T10:00:00Z");
const later = (secs: number): Date => new Date(t0.getTime() + secs * 1000);

describe("store", () => {
  it("lets a ticket be claimed only once while it is queued or running", () => {
    const s = new Store(":memory:");
    const id = s.claim("o/r#1", t0);
    expect(id).toBeTypeOf("number");
    expect(s.claim("o/r#1", t0)).toBeUndefined();
    s.startUpTo(5, t0);
    expect(s.claim("o/r#1", t0)).toBeUndefined();
    s.finish(id ?? 0, later(60), { outcome: "pr-opened" });
    expect(s.claim("o/r#1", later(61))).toBeTypeOf("number");
  });

  it("never starts more than the cap, oldest first", () => {
    const s = new Store(":memory:");
    for (const n of [3, 1, 2]) s.claim(`o/r#${String(n)}`, t0);
    expect(s.startUpTo(2, t0).map((r) => r.ticket)).toEqual(["o/r#3", "o/r#1"]);
    expect(s.startUpTo(2, t0)).toEqual([]);
    const first = s.active()[0];
    s.finish(first?.id ?? 0, later(5), { outcome: "plan-posted" });
    expect(s.startUpTo(2, t0).map((r) => r.ticket)).toEqual(["o/r#2"]);
  });

  it("marks runs from a stopped process cut off", () => {
    const s = new Store(":memory:");
    s.claim("o/r#1", t0);
    s.claim("o/r#2", t0);
    s.startUpTo(1, t0);
    expect(s.cutOffRunning(later(9))).toEqual(["o/r#1"]);
    expect(s.ledger().map((r) => [r.ticket, r.state, r.outcome])).toEqual([
      ["o/r#1", "done", "cut-off"],
      ["o/r#2", "queued", null],
    ]);
  });

  it("cancels only queued runs", () => {
    const s = new Store(":memory:");
    const a = s.claim("o/r#1", t0) ?? 0;
    s.cancel(a, later(1), "gone");
    expect(s.active()).toEqual([]);
    expect(s.ledger()[0]).toMatchObject({ outcome: "cancelled", error: "gone" });
  });
});

describe("ledger", () => {
  it("prints a table with how long each run took", () => {
    const s = new Store(":memory:");
    const id = s.claim("o/r#1", t0) ?? 0;
    s.startUpTo(1, later(2));
    s.finish(id, later(127), {
      phase: "build",
      outcome: "pr-opened",
      pullRequest: "https://x/pull/9",
    });
    s.claim("o/r#2", t0);
    const text = renderLedger(s.ledger(), later(200));
    expect(text).toContain("o/r#1");
    expect(text).toContain("2m 05s");
    expect(text).toContain("https://x/pull/9");
    expect(text.split("\n").at(-1)).toMatch(/o\/r#2 .*queued/);
    expect(renderLedger([], t0)).toBe("No runs yet.");
  });
});

/** Just enough of GitHub's issues API for the control plane, in memory. */
class FakeGitHub {
  issues = new Map<
    number,
    { number: number; title: string; state: "open" | "closed"; labels: string[] }
  >();
  blockers = new Map<number, number[]>();
  bodies = new Map<number, string>();
  openPrBranches = new Set<string>();
  /** Branches whose pull request has merge conflicts, with the head commit. */
  conflicted = new Map<string, string>();
  parent = new Map<number, number>();
  closedPulls: object[] = [];
  /** Who added ash:go to a ticket. Everything else is o's doing, who can write. */
  releasedBy = new Map<number, string>();
  editedBy = new Map<number, string>();
  calls: string[] = [];
  /** Tickets' own statuses, by name. */
  statuses = new Map<number, string>();

  add(number: number, labels: string[], state: "open" | "closed" = "open"): void {
    this.issues.set(number, { number, title: `Ticket ${String(number)}`, state, labels });
  }

  setLabels(n: number, labels: string[]): void {
    const i = this.issues.get(n);
    if (i) i.labels = labels;
  }

  labels(n: number): string[] {
    return this.issues.get(n)?.labels ?? [];
  }

  private view(n: number) {
    const i = this.issues.get(n);
    if (!i) throw Object.assign(new Error("404"), { status: 404 });
    return {
      ...i,
      id: n,
      body: this.bodies.get(n) ?? "",
      html_url: `https://x/${String(n)}`,
      labels: i.labels.map((name) => ({ name })),
      status: { id: 1, name: this.statuses.get(n) ?? "Todo", category: "started" },
    };
  }

  async get<T>(path: string): Promise<T> {
    this.calls.push(`GET ${path}`);
    const login = /\/collaborators\/([^/]+)\/permission$/.exec(path)?.[1];
    if (login) return { permission: login === "o" ? "admin" : "read" } as T;
    if (path.endsWith("/planning-statuses"))
      return ["In progress", "In review"].map((name, id) => ({
        id,
        name,
        category: "started",
      })) as T;
    const pulls = /\/pulls\?state=open&head=([^&]+)/.exec(path);
    if (pulls?.[1]) {
      const branch = decodeURIComponent(pulls[1]).split(":")[1] ?? "";
      return (this.openPrBranches.has(branch) ? [{}] : []) as T;
    }
    if (path.includes("/pulls?state=closed")) return this.closedPulls as T;
    const pull = /\/pulls\/(\d+)$/.exec(path);
    if (pull?.[1]) return this.pull(Number(pull[1])) as T;
    const parent = /\/issues\/(\d+)\/parent$/.exec(path);
    if (parent?.[1]) {
      const p = this.parent.get(Number(parent[1]));
      if (p === undefined) {
        const { GitHubError } = await import("../src/github/client.js");
        throw new GitHubError(404, "GET", path, "none");
      }
      return this.view(p) as T;
    }
    const one = /\/issues\/(\d+)$/.exec(path);
    if (one?.[1]) return this.view(Number(one[1])) as T;
    throw new Error(`unexpected GET ${path}`);
  }

  /** Pull requests are numbered 100 + the ticket's number. */
  private pull(n: number) {
    const branch = [...this.openPrBranches].find((b) => b.startsWith(`ash/${String(n - 100)}-`));
    if (!branch) throw new Error(`no pull ${String(n)}`);
    const sha = this.conflicted.get(branch);
    return { number: n, head: { ref: branch, sha: sha ?? "abc" }, mergeable: sha === undefined };
  }

  async list<T>(path: string): Promise<T[]> {
    await Promise.resolve();
    this.calls.push(`LIST ${path}`);
    if (path.endsWith("/pulls?state=open")) {
      return [...this.openPrBranches].map((b) => {
        const n = Number(/^ash\/(\d+)/.exec(b)?.[1] ?? 899);
        return {
          number: 100 + n,
          title: `Pull for ${b}`,
          html_url: `https://x/pull/${b}`,
          base: { ref: "main", sha: "" },
          head: { ref: b, sha: "x" },
        };
      }) as T[];
    }
    const byLabel = /\/issues\?state=(open|closed)&labels=([^&]+)/.exec(path);
    if (byLabel?.[1] && byLabel[2]) {
      const label = decodeURIComponent(byLabel[2]);
      return [...this.issues.values()]
        .filter((i) => i.state === byLabel[1] && i.labels.includes(label))
        .map((i) => this.view(i.number)) as T[];
    }
    const blocked = /\/issues\/(\d+)\/dependencies\/blocked_by/.exec(path);
    if (blocked?.[1]) {
      return (this.blockers.get(Number(blocked[1])) ?? []).map((n) => this.view(n)) as T[];
    }
    if (/\/labels\?|\/labels$/.test(path)) return [];
    const subs = /\/issues\/(\d+)\/sub_issues/.exec(path);
    if (subs?.[1]) {
      const epic = Number(subs[1]);
      return [...this.parent.entries()]
        .filter(([, p]) => p === epic)
        .map(([c]) => this.view(c)) as T[];
    }
    throw new Error(`unexpected LIST ${path}`);
  }

  private history(body: unknown) {
    const n = (body as { variables: { number: number } }).variables.number;
    const by = (login: string) => ({ __typename: "User", login });
    const nodes = this.labels(n).includes("ash:go")
      ? [
          {
            createdAt: "2026-12-19T09:30:00Z",
            actor: by(this.releasedBy.get(n) ?? "o"),
            label: { name: "ash:go" },
          },
        ]
      : [];
    const issue = {
      createdAt: "2026-12-19T09:00:00Z",
      author: by("o"),
      lastEditedAt: this.editedBy.has(n) ? "2026-12-19T09:45:00Z" : null,
      editor: by(this.editedBy.get(n) ?? "o"),
      timelineItems: { nodes },
    };
    return { data: { repository: { issue } } };
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    this.calls.push(`${method} ${path}`);
    const remove = /\/issues\/(\d+)\/labels\/(.+)$/.exec(path);
    if (method === "DELETE" && remove?.[1] && remove[2]) {
      const i = this.issues.get(Number(remove[1]));
      const name = decodeURIComponent(remove[2]);
      if (i) i.labels = i.labels.filter((l) => l !== name);
      return undefined as T;
    }
    const add = /\/issues\/(\d+)\/labels$/.exec(path);
    if (method === "POST" && add?.[1]) {
      const i = this.issues.get(Number(add[1]));
      if (i) i.labels.push(...(body as { labels: string[] }).labels);
      return undefined as T;
    }
    if (method === "POST" && path.endsWith("/labels")) return undefined as T;
    if (path === "/graphql") return this.history(body) as T;
    const { status } = (body ?? {}) as { status?: string };
    if (method === "PATCH" && status) {
      const n = Number(path.split("/").at(-1));
      this.statuses.set(n, status);
      return this.view(n) as T;
    }
    if (method === "PATCH") return undefined as T;
    if (method === "GET") return this.get<T>(path);
    throw new Error(`unexpected ${method} ${path}`);
  }
}

const repo = { owner: "o", name: "r" };

function setup(maxRuns = 1, watchWaiting = false, more: Partial<DaemonOptions> = {}) {
  const gh = new FakeGitHub();
  const host = new GitHubHost(gh as unknown as GitHub, repo);
  const hosts = { tracker: host, forge: host };
  const store = new Store(":memory:");
  const started: number[] = [];
  const attempts: Attempt[] = [];
  const finishers = new Map<number, (r: Partial<RunRecord>) => void>();
  const failers = new Map<number, (e: Error) => void>();
  const lines: string[] = [];
  const usage = new Map<number, (u: AgentUsage) => void>();
  const clock = { now: new Date() };
  const daemon = new Daemon({
    store,
    projects: [hosts],
    maxRuns,
    treeEvery: 1000,
    watchWaiting,
    pauseAt: 0.9,
    ...more,
    now: () => clock.now,
    log: (l) => lines.push(l),
    runTicket: (t, _hosts, onUsage, attempt) => {
      attempts.push(attempt);
      usage.set(t.number, onUsage);
      started.push(t.number);
      // A real run takes ash:go off as it starts.
      const issue = gh.issues.get(t.number);
      if (issue) issue.labels = issue.labels.filter((l) => l !== "ash:go").concat("ash:working");
      return new Promise<RunRecord>((resolve, reject) => {
        finishers.set(t.number, (r) => {
          if (issue) issue.labels = issue.labels.filter((l) => l !== "ash:working");
          resolve({
            phase: "plan",
            outcome: "plan-posted",
            pullRequest: null,
            error: null,
            folder: "/f",
            ...r,
          } as RunRecord);
        });
        failers.set(t.number, reject);
      });
    },
  });
  const settle = () => new Promise((r) => setTimeout(r, 0));
  return {
    gh,
    hosts,
    store,
    daemon,
    started,
    attempts,
    finishers,
    failers,
    lines,
    settle,
    usage,
    clock,
  };
}

describe("control plane", () => {
  it("starts tickets released with ash:go, up to the cap, in order", async () => {
    const { gh, daemon, started, finishers, settle } = setup(1);
    gh.add(2, ["ash:go"]);
    gh.add(1, ["ash:go"]);
    gh.add(3, []);
    await daemon.poll();
    expect(started).toEqual([2]);
    await daemon.poll();
    expect(started).toEqual([2]);
    finishers.get(2)?.({});
    await settle();
    await daemon.poll();
    expect(started).toEqual([2, 1]);
  });

  it("doesn't start blocked tickets or epics, and says why once", async () => {
    const { gh, daemon, started, lines } = setup(3);
    gh.add(1, []);
    gh.add(2, ["ash:go"]);
    gh.blockers.set(2, [1]);
    gh.add(3, ["ash:go", "ash:epic"]);
    await daemon.poll();
    await daemon.poll();
    expect(started).toEqual([]);
    expect(lines.filter((l) => l.includes("blocked by #1"))).toHaveLength(1);
    expect(lines.some((l) => l.includes("o/r#3: not starting: it is an epic"))).toBe(true);
    // Closing the blocker lets the ticket start on the next poll.
    const blocker = gh.issues.get(1);
    if (blocker) blocker.state = "closed";
    await daemon.poll();
    expect(started).toEqual([2]);
  });

  it("waits for a ticket in another repository, named in the description", async () => {
    const elsewhere = {
      gitlabUrl: "https://gitlab.com",
      open: () => Promise.reject(new Error("404: Not Found")),
    };
    const { gh, daemon, started, lines, hosts } = setup(1);
    Object.assign(hosts, { elsewhere });
    gh.add(2, ["ash:go"]);
    gh.bodies.set(2, "## Blocked by\n\n- o/api#7");
    await daemon.poll();
    await daemon.poll();
    expect(started).toEqual([]);
    expect(lines.filter((l) => l.includes("can't tell whether o/api#7 is done"))).toHaveLength(1);
    const api = { name: "o/api", getIssue: () => Promise.resolve({ state: "closed" }) };
    elsewhere.open = () => Promise.resolve(api) as never;
    await daemon.poll();
    expect(started).toEqual([2]);
  });

  it("acts on an open pull request when a person adds ash:go", async () => {
    const { gh, daemon, started } = setup(2);
    gh.add(4, ["ash:pr-open"]);
    gh.openPrBranches.add("ash/4-ticket-4");
    await daemon.poll();
    expect(started).toEqual([]);
    gh.setLabels(4, ["ash:pr-open", "ash:go"]);
    await daemon.poll();
    expect(started).toEqual([4]);
  });

  it("takes on a pull request's merge conflict once for each head commit", async () => {
    const { gh, daemon, started, finishers, settle, lines } = setup(2);
    gh.add(6, ["ash:pr-open"]);
    gh.add(7, ["ash:pr-open", "ash:needs-human"]);
    gh.openPrBranches.add("ash/6-ticket-6");
    gh.openPrBranches.add("ash/7-ticket-7");
    gh.conflicted.set("ash/6-ticket-6", "head1");
    gh.conflicted.set("ash/7-ticket-7", "head1");
    await daemon.poll();
    expect(started).toEqual([6]);
    expect(lines).toContain("o/r#6: queued: its pull request has merge conflicts");
    finishers.get(6)?.({});
    await settle();
    // Still conflicted at the same head: not tried again, even after settling.
    await daemon.poll();
    expect(started).toEqual([6]);
    // The branch moved and still conflicts: try again (after the settling window).
    gh.conflicted.set("ash/6-ticket-6", "head2");
    (daemon as unknown as { finishedAt: Map<string, number> }).finishedAt.clear();
    await daemon.poll();
    expect(started).toEqual([6, 6]);
  });

  describe("when the project's own CI fails on a pull request", () => {
    const minute = 60_000;
    /** Ticket 6 has an open pull request, whose jobs and base's jobs the test decides. */
    const failing = (maxAttempts: number | undefined = 3) => {
      const told: RunSummary[] = [];
      const t = setup(2, true, {
        ci: () => Promise.resolve(maxAttempts ? { maxAttempts } : undefined),
        notify: (_p, what) => Promise.resolve(void told.push(what)),
      });
      const state = {
        own: [job("test", "failed")],
        base: [] as CiJob[],
        sha: "head1",
        reads: 0,
        error: undefined as Error | undefined,
      };
      const posted: string[] = [];
      Object.assign(t.hosts.forge, {
        pullCi: () => {
          state.reads += 1;
          return state.error ? Promise.reject(state.error) : Promise.resolve(state.own);
        },
        branchCi: () => Promise.resolve(state.base),
        getPull: (number: number) =>
          Promise.resolve({
            number,
            html_url: "https://x/pull/106",
            base: { ref: "main", sha: "" },
            head: { ref: "ash/6-ticket-6", sha: state.sha },
            mergeable: true,
          }),
        addComment: (_n: number, body: string) => {
          posted.push(body);
          return Promise.resolve({ html_url: "https://x/comment" });
        },
      });
      t.gh.add(6, ["ash:pr-open"]);
      t.gh.openPrBranches.add("ash/6-ticket-6");
      const pass = async (ms: number): Promise<void> => {
        t.clock.now = new Date(t.clock.now.getTime() + ms);
        await t.daemon.poll();
      };
      const finish = async (sha: string): Promise<void> => {
        t.finishers.get(6)?.({ outcome: "pr-updated" });
        await t.settle();
        state.sha = sha;
      };
      return { ...t, state, told, posted, pass, finish };
    };
    const job = (name: string, state: CiJob["state"]): CiJob => ({
      name,
      state,
      url: `https://ci/${name}`,
    });

    it("has it fixed once for each commit, then asks a person after enough tries", async () => {
      const t = failing(2);
      await t.pass(0);
      expect(t.started).toEqual([6]);
      expect(t.lines).toContain("o/r#6: queued: CI failed on its pull request (try 1 of 2)");
      // That run changed nothing: the same commit isn't tried again.
      await t.finish("head1");
      await t.pass(10 * minute);
      await t.pass(10 * minute);
      expect(t.started).toEqual([6]);
      expect(t.posted).toEqual([]);
      t.state.sha = "head2";
      await t.pass(2 * minute);
      expect(t.started).toEqual([6, 6]);
      await t.finish("head3");
      await t.pass(2 * minute);
      await t.pass(2 * minute);
      expect(t.started).toEqual([6, 6]);
      expect(t.gh.labels(6)).toEqual(["ash:pr-open", "ash:needs-human"]);
      expect(t.posted).toHaveLength(1);
      expect(t.posted[0]).toContain("tried 2 times");
      expect(t.posted[0]).toContain("[`test`](https://ci/test)");
      expect(t.told).toMatchObject([{ ticket: "o/r#6", outcome: "stopped", stop: { kind: "CI" } }]);

      // Someone had their say, so Ash may try again.
      t.gh.setLabels(6, ["ash:pr-open", "ash:go"]);
      await t.pass(2 * minute);
      expect(t.started).toEqual([6, 6, 6]);
      t.gh.setLabels(6, ["ash:pr-open", "ash:working"]);
      await t.finish("head4");
      t.gh.setLabels(6, ["ash:pr-open"]);
      await t.pass(2 * minute);
      expect(t.started).toEqual([6, 6, 6, 6]);
    });

    it("doesn't repeat what a run that a person asked for tried at the same commit", async () => {
      const t = failing();
      t.gh.setLabels(6, ["ash:pr-open", "ash:go"]);
      await t.pass(0);
      t.finishers.get(6)?.({ outcome: "no-changes", ci: { pull: 106, sha: "head1" } });
      await t.settle();
      await t.pass(5 * minute);
      expect(t.started).toEqual([6]);
    });

    it("leaves alone what the base branch fails too, and says so on the status page", async () => {
      const t = failing();
      t.state.base = [job("test", "failed")];
      await t.pass(0);
      await t.pass(40 * minute);
      expect(t.started).toEqual([]);
      expect(t.daemon.status().ci).toMatchObject([
        { key: "o/r#6", why: expect.stringContaining("main fails the same: test") as string },
      ]);
    });

    it("waits for jobs that still run, and for the base's own CI, but not for ever", async () => {
      const t = failing();
      t.state.own = [job("test", "failed"), job("slow", "running")];
      await t.pass(0);
      expect(t.started).toEqual([]);
      expect(t.daemon.status().ci[0]?.why).toBe("CI is still running, and has failed so far: test");
      t.state.own = [job("test", "failed")];
      t.state.base = [job("test", "running")];
      await t.pass(minute);
      expect(t.started).toEqual([]);
      expect(t.daemon.status().ci[0]?.why).toContain("waiting to see whether main fails it too");
      await t.pass(30 * minute);
      expect(t.started).toEqual([6]);
    });

    it("asks the code host less often once CI has finished, until there is news", async () => {
      const t = failing();
      t.state.own = [job("test", "passed")];
      await t.pass(0);
      expect(t.daemon.status().ci).toEqual([]);
      await t.pass(11 * minute);
      const { reads } = t.state;
      await t.pass(minute);
      await t.pass(minute);
      expect(t.state.reads).toBe(reads);
      t.daemon.ciChanged();
      await t.pass(1000);
      expect(t.state.reads).toBe(reads + 1);
    });

    it("never reads CI when the project turned it off", async () => {
      const t = failing(0);
      await t.pass(0);
      expect(t.state.reads).toBe(0);
      expect(t.started).toEqual([]);
      expect(t.daemon.status().ci).toEqual([]);
    });

    it("carries on with everything else when CI can't be read, and says so once", async () => {
      const t = failing();
      t.state.error = new Error("no access to CI");
      t.gh.add(7, ["ash:go"]);
      await t.pass(0);
      await t.pass(10 * minute);
      expect(t.started).toEqual([7]);
      expect(t.daemon.status().problems).toEqual([
        "o/r: could not read the project's CI: no access to CI",
      ]);
      expect(t.lines.filter((l) => l.includes("no access to CI"))).toHaveLength(1);
      t.state.error = undefined;
      await t.pass(10 * minute);
      expect(t.daemon.status().problems).toEqual([]);
      expect(t.started).toEqual([7, 6]);
    });

    it("shows the CI of a ticket that waits for a person, but leaves it alone", async () => {
      const t = failing();
      t.gh.setLabels(6, ["ash:pr-open", "ash:needs-human"]);
      await t.pass(0);
      expect(t.started).toEqual([]);
      expect(t.daemon.status().ci[0]?.why).toBe("CI failed: test");
    });

    it("leaves it alone when someone who can't write changed the ticket", async () => {
      const t = failing();
      t.gh.editedBy.set(6, "visitor");
      await t.pass(0);
      expect(t.started).toEqual([]);
      expect(t.posted).toEqual([]);
    });

    it("drops a queued fix when CI passes after all", async () => {
      const t = failing();
      t.gh.add(1, ["ash:go"]);
      t.gh.add(2, ["ash:go"]);
      t.state.own = [job("test", "running")];
      await t.pass(0);
      expect(t.started).toEqual([1, 2]);
      t.state.own = [job("test", "failed")];
      await t.pass(minute);
      expect(t.store.active().map((r) => r.ticket)).toContain("o/r#6");
      t.state.own = [job("test", "passed")];
      await t.pass(minute);
      expect(t.lines).toContain(
        "o/r#6: dropped from the queue: its pull request no longer needs it",
      );
      t.state.own = [job("test", "failed")];
      await t.pass(5 * minute);
      expect(t.store.active().map((r) => r.ticket)).toContain("o/r#6");
    });
  });

  it("starts only tickets released by someone who can write, and says why once", async () => {
    const { gh, daemon, started, lines } = setup(3);
    gh.add(1, ["ash:go"]);
    gh.releasedBy.set(1, "visitor");
    gh.add(2, ["ash:go"]);
    await daemon.poll();
    await daemon.poll();
    expect(started).toEqual([2]);
    expect(lines.filter((l) => l.startsWith("o/r#1:"))).toEqual([
      "o/r#1: not starting: visitor added ash:go, but can't write to the project",
    ]);
  });

  it("leaves a merge conflict alone when someone who can't write changed the ticket", async () => {
    const { gh, daemon, started, lines } = setup(2);
    for (const n of [6, 7]) {
      const branch = `ash/${String(n)}-ticket-${String(n)}`;
      gh.add(n, ["ash:pr-open"]);
      gh.openPrBranches.add(branch);
      gh.conflicted.set(branch, "head1");
    }
    gh.editedBy.set(6, "visitor");
    await daemon.poll();
    await daemon.poll();
    expect(started).toEqual([7]);
    expect(lines.filter((l) => l.includes("not starting: visitor"))).toHaveLength(1);
  });

  it("drops a queued ticket when a person removes ash:go", async () => {
    const { gh, store, daemon, started } = setup(1);
    gh.add(1, ["ash:go"]);
    gh.add(2, ["ash:go"]);
    await daemon.poll();
    gh.setLabels(2, []);
    await daemon.poll();
    expect(started).toEqual([1]);
    expect(store.ledger().find((r) => r.ticket === "o/r#2")?.outcome).toBe("cancelled");
  });

  it("records the outcome and takes ash:go off a ticket whose run failed", async () => {
    const { gh, store, daemon, failers, settle } = setup(1);
    gh.add(5, ["ash:go"]);
    await daemon.poll();
    // As if the run failed before it took ash:go off.
    gh.setLabels(5, ["ash:go"]);
    failers.get(5)?.(new Error("docker is not running"));
    await settle();
    await daemon.idle();
    expect(store.ledger()[0]).toMatchObject({ outcome: "failed", error: "docker is not running" });
    expect(gh.labels(5)).not.toContain("ash:go");
  });

  /** Ends a ticket's run as if the code host had gone away. */
  const cut = async (t: ReturnType<typeof setup>, n: number): Promise<void> => {
    t.failers.get(n)?.(new HostError(503, "Unavailable"));
    await t.settle();
    await t.daemon.idle();
  };
  const minutes = (n: number): number => n * 60_000;

  it("carries on by itself with a ticket the code host interrupted, waiting longer each time", async () => {
    const t = setup(1);
    t.gh.add(5, ["ash:go"]);
    await t.daemon.poll();
    for (const [i, wait] of [5, 15, 30, 60, 120].entries()) {
      await cut(t, 5);
      expect(t.store.ledger().at(-1)?.outcome).toBe("interrupted");
      t.clock.now = new Date(t.clock.now.getTime() + minutes(wait - 1));
      await t.daemon.poll();
      expect(t.started).toHaveLength(i + 1);
      expect(t.gh.labels(5)).toContain("ash:working");
      expect(t.daemon.status().held[0]?.why).toContain("carries on by itself");
      t.clock.now = new Date(t.clock.now.getTime() + minutes(2));
      await t.daemon.poll();
      expect(t.started).toHaveLength(i + 2);
      expect(t.daemon.status().held).toEqual([]);
    }
    expect(t.attempts.map((a) => a.carryOn)).toEqual([false, true, true, true, true, true]);
    expect(t.attempts.map((a) => a.comesBack)).toEqual([true, true, true, true, true, false]);
    await cut(t, 5);
    expect(t.store.ledger().at(-1)?.outcome).toBe("failed");
    expect(t.gh.labels(5)).toEqual([]);
    t.clock.now = new Date(t.clock.now.getTime() + minutes(600));
    await t.daemon.poll();
    expect(t.started).toHaveLength(6);
  });

  it("doesn't take the ash:go an interrupted run left for a new one, but does take a new one", async () => {
    const t = setup(1);
    t.gh.add(5, ["ash:go"]);
    await t.daemon.poll();
    // As if the run was interrupted before it could take ash:go off, or since then by a person.
    await cut(t, 5);
    t.gh.setLabels(5, ["ash:go"]);
    await t.daemon.poll();
    expect(t.started).toHaveLength(1);
    const row = t.store.interrupted()[0];
    t.store.finish(row?.id ?? 0, new Date("2026-12-19T09:00:00Z"), { outcome: "interrupted" });
    t.clock.now = new Date("2026-12-19T09:01:00Z");
    await t.daemon.poll();
    expect(t.started).toHaveLength(2);
    expect(t.attempts[1]).toEqual({ carryOn: true, comesBack: true });
  });

  it("still carries on after Ash itself restarts", async () => {
    const t = setup(1);
    t.gh.add(5, ["ash:go"]);
    await t.daemon.poll();
    await cut(t, 5);
    const started: Attempt[] = [];
    const next = new Daemon({
      store: t.store,
      projects: [t.hosts],
      maxRuns: 1,
      now: () => new Date(t.clock.now.getTime() + minutes(6)),
      runTicket: (_t, _h, _u, attempt) => {
        started.push(attempt);
        return new Promise(() => undefined);
      },
    });
    next.recover();
    await next.poll();
    expect(started).toEqual([{ carryOn: true, comesBack: true }]);
  });

  describe("when Ash itself was cut off", () => {
    /** Ends Ash in the middle of its runs, and starts it again on the same ledger. */
    const restart = (t: ReturnType<typeof setup>) => {
      const started: Attempt[] = [];
      const told: RunSummary[] = [];
      const comments: Comment[] = [];
      const host = t.hosts.tracker;
      host.listComments = () => Promise.resolve([...comments]);
      host.addComment = (_n, body) => {
        const c = { id: 1, body, created_at: new Date().toISOString(), html_url: "", user: null };
        comments.push(c);
        return Promise.resolve(c);
      };
      const daemon = new Daemon({
        store: t.store,
        projects: [t.hosts],
        maxRuns: 1,
        now: () => t.clock.now,
        notify: (_p, what) => {
          told.push(what);
          return Promise.resolve();
        },
        runTicket: (_t, _h, _u, attempt) => {
          started.push(attempt);
          return new Promise(() => undefined);
        },
      });
      daemon.recover();
      return { daemon, started, told, comments };
    };
    const cutOff = async (times: number) => {
      const t = setup(1);
      t.gh.add(5, ["ash:go"]);
      await t.daemon.poll();
      let next = restart(t);
      for (let n = 1; n < times; n += 1) {
        await next.daemon.poll();
        expect(next.started).toEqual([{ carryOn: true, comesBack: true }]);
        next = restart(t);
      }
      return { ...t, next };
    };

    it("carries on at once, and keeps the ticket's label", async () => {
      const { gh, store, next } = await cutOff(1);
      expect(next.daemon.status().held[0]?.why).toContain("Cut off when Ash stopped");
      await next.daemon.poll();
      expect(next.started).toEqual([{ carryOn: true, comesBack: true }]);
      expect(gh.labels(5)).toEqual(["ash:working"]);
      expect(store.ledger().map((r) => r.outcome)).toEqual(["cut-off", null]);
    });

    it("leaves runs alone that an older Ash marked abandoned", async () => {
      const t = setup(1);
      t.gh.add(5, []);
      const id = t.store.claim("o/r#5", t0) ?? 0;
      t.store.finish(id, t0, { outcome: "abandoned" });
      await t.daemon.poll();
      expect(t.started).toEqual([]);
    });

    it("asks a person the third time in a row, once, and starts again when they say so", async () => {
      const { gh, store, next, clock } = await cutOff(3);
      // As if Ash was cut off once more, between saying so and noting that it had.
      const giveUp = store.giveUp.bind(store);
      store.giveUp = () => {
        throw new Error("cut off");
      };
      await next.daemon.poll();
      store.giveUp = giveUp;
      await next.daemon.poll();
      expect(next.comments).toHaveLength(1);
      expect(next.comments[0]?.body).toContain("cut off 3 times in a row");
      expect(next.told.map((w) => w.outcome)).toEqual(["failed"]);
      expect(new Set(gh.labels(5))).toEqual(new Set(["ash:needs-human"]));
      await next.daemon.poll();
      expect(next.started).toEqual([]);

      clock.now = new Date(clock.now.getTime() + minutes(1));
      gh.setLabels(5, ["ash:needs-human", "ash:go"]);
      await next.daemon.poll();
      expect(next.started).toEqual([{ carryOn: false, comesBack: true }]);
    });

    it("goes on without asking when a person has added ash:go since", async () => {
      const t = await cutOff(3);
      t.hosts.tracker.history = () =>
        Promise.resolve({
          released: [{ at: new Date(Date.now() + 1000).toISOString(), by: "o", canWrite: true }],
          written: [],
        });
      t.gh.setLabels(5, ["ash:working", "ash:go"]);
      await t.next.daemon.poll();
      expect(t.next.comments).toEqual([]);
      expect(t.next.started).toHaveLength(1);
    });

    it("stops learning from a pull request that cuts it off each time", () => {
      const s = new Store(":memory:");
      for (let n = 0; n < 3; n += 1) {
        expect(s.hasRun("o/r!1")).toBe(false);
        s.claim("o/r!1", t0);
        s.startUpTo(1, t0);
        s.cutOffRunning(t0);
      }
      expect(s.hasRun("o/r!1")).toBe(true);
    });
  });

  it("tidies labels that don't match what is running", async () => {
    const { gh, daemon, lines } = setup(1);
    gh.add(1, ["ash:working"]);
    gh.add(2, ["ash:pr-open", "ash:needs-human"]);
    gh.add(3, ["ash:pr-open"]);
    gh.openPrBranches.add("ash/3-ticket-3");
    gh.add(4, ["ash:pr-open", "ash:sandbox"], "closed");
    await daemon.poll();
    expect(gh.labels(1)).toEqual([]);
    expect(gh.labels(2)).toEqual([]);
    expect(gh.labels(3)).toEqual(["ash:pr-open"]);
    expect(gh.labels(4)).toEqual(["ash:sandbox"]);
    expect(lines.some((l) => l.includes("removed stale ash:working"))).toBe(true);
  });

  it("takes a ticket out of review when its pull request is closed, but not when it's merged", async () => {
    const { gh, daemon } = setup(1);
    const pull = (n: number, at: string, merged_at: string | null) => ({
      number: n,
      head: { ref: `ash/${String(n % 100)}-x`, sha: "x" },
      closed_at: at,
      merged_at,
    });
    gh.closedPulls = [
      pull(102, "2026-12-19T09:00:00Z", null),
      pull(103, "2026-12-19T09:00:00Z", null),
      pull(203, "2026-12-19T10:00:00Z", "2026-12-19T10:00:00Z"),
    ];
    for (const n of [2, 3]) {
      gh.add(n, ["ash:pr-open"]);
      gh.statuses.set(n, "In review");
    }
    await daemon.poll();
    expect(gh.statuses.get(2)).toBe("In progress");
    expect(gh.statuses.get(3)).toBe("In review");
  });

  it("holds new tickets near the weekly limit, and starts them once it resets", async () => {
    const { gh, store, daemon, started, finishers, lines, settle, usage, clock } = setup(2);
    const resetsAt = new Date(clock.now.getTime() + 3 * 86_400_000);
    const spent = (used: number): AgentUsage => ({
      costUsd: 1,
      limits: [{ name: "seven_day", used, exhausted: false, resetsAt: resetsAt.toISOString() }],
    });
    gh.add(1, ["ash:go"]);
    await daemon.poll();
    usage.get(1)?.(spent(0.92));
    gh.add(2, ["ash:go"]);
    gh.add(3, ["ash:go"]);
    await daemon.poll();
    await daemon.poll();
    // The running ticket carries on; the others wait, and say so.
    expect(started).toEqual([1]);
    expect(daemon.running).toBe(1);
    expect(gh.labels(2)).toEqual(["ash:go", "ash:paused"]);
    expect(lines.filter((l) => l.startsWith("Pausing new tickets until"))).toHaveLength(1);
    finishers.get(1)?.({});
    await settle();
    // Taking ash:go off a waiting ticket still drops it from the queue.
    gh.setLabels(3, ["ash:paused"]);
    await daemon.poll();
    expect(gh.labels(3)).toEqual([]);
    expect(store.active().map((r) => r.ticket)).toEqual(["o/r#2"]);
    clock.now = new Date(resetsAt.getTime() + 1000);
    await daemon.poll();
    expect(started).toEqual([1, 2]);
    expect(gh.labels(2)).toEqual(["ash:working"]);
    expect(lines).toContain("The usage limit has reset: starting tickets again");
  });

  it("clears ash:paused left from before a restart", async () => {
    const { gh, daemon } = setup(1);
    gh.add(1, ["ash:paused"]);
    await daemon.poll();
    expect(gh.labels(1)).toEqual([]);
  });

  it("stops starting work when draining, and lets running work finish", async () => {
    const { gh, daemon, started, finishers } = setup(2);
    gh.add(1, ["ash:go"]);
    await daemon.poll();
    daemon.drain();
    gh.add(2, ["ash:go"]);
    await daemon.poll();
    expect(started).toEqual([1]);
    const idle = daemon.idle();
    finishers.get(1)?.({});
    await idle;
    expect(daemon.running).toBe(0);
  });

  it("names tickets one way", () => {
    const host = new GitHubHost(new FakeGitHub() as unknown as GitHub, repo);
    expect(ticketKey({ tracker: host, forge: host }, 12)).toBe("o/r#12");
    expect(parseTicketKey("steview/ash-sandbox#54")).toEqual({
      owner: "steview",
      repo: "ash-sandbox",
      number: 54,
    });
    expect(parseTicketKey("group/sub/name#3")).toEqual({
      owner: "group/sub",
      repo: "name",
      number: 3,
    });
  });
});

describe("keyed mutex", () => {
  it("runs work for one key one at a time, and other keys freely", async () => {
    const m = new KeyedMutex();
    const order: string[] = [];
    const step = (name: string, ms: number) => async () => {
      order.push(`${name} start`);
      await new Promise((r) => setTimeout(r, ms));
      order.push(`${name} end`);
    };
    await Promise.all([
      m.run("a", step("a1", 20)),
      m.run("a", step("a2", 1)),
      m.run("b", step("b1", 1)),
    ]);
    expect(order.indexOf("a1 end")).toBeLessThan(order.indexOf("a2 start"));
    expect(order.indexOf("b1 end")).toBeLessThan(order.indexOf("a1 end"));
  });

  it("carries on after a failure", async () => {
    const m = new KeyedMutex();
    await expect(m.run("a", () => Promise.reject(new Error("x")))).rejects.toThrow("x");
    await expect(m.run("a", () => Promise.resolve(1))).resolves.toBe(1);
  });
});

describe("learning from finished pull requests", () => {
  const closed = (number: number, ref: string, closed_at: string, from = "o/r") => ({
    number,
    closed_at,
    merged_at: null,
    head: { ref, sha: "x", repo: { full_name: from } },
  });

  function learner() {
    const gh = new FakeGitHub();
    const host = new GitHubHost(gh as unknown as GitHub, repo);
    const store = new Store(":memory:");
    const learnt: string[] = [];
    const clock = { now: t0 };
    let fail = false;
    const daemon = new Daemon({
      store,
      projects: [{ tracker: host, forge: host }],
      maxRuns: 5,
      now: () => clock.now,
      runTicket: () => Promise.reject(new Error("not a ticket")),
      learn: (pull, _hosts, onUsage) => {
        onUsage({ costUsd: 0.25, limits: [] });
        learnt.push(`${String(pull.number)} ${pull.key ?? ""}`);
        if (fail) return Promise.reject(new Error("lost connection"));
        return Promise.resolve({ phase: "learn", outcome: "nothing-learnt" } as RunRecord);
      },
    });
    const poll = async () => {
      await daemon.poll();
      await daemon.idle();
    };
    return { gh, store, daemon, learnt, clock, poll, failNext: () => (fail = true) };
  }

  it("learns once from each of Ash's own, a few minutes after it closes", async () => {
    const { gh, store, learnt, clock, poll } = learner();
    gh.closedPulls = [closed(1, "ash/1-old", "2026-12-19T09:00:00Z")];
    await poll();
    gh.closedPulls.push(
      closed(2, "ash/2-new", "2026-12-19T10:01:00Z"),
      closed(3, "feature/mine", "2026-12-19T10:01:00Z"),
      closed(4, "ash/4-fork", "2026-12-19T10:01:00Z", "stranger/r"),
      closed(5, "ash/rules", "2026-12-19T10:01:00Z"),
    );
    clock.now = later(5 * 60);
    await poll();
    expect(learnt).toEqual([]);
    clock.now = later(12 * 60);
    await poll();
    await poll();
    expect(learnt).toEqual(["2 learn-2"]);
    expect(store.ledger()[0]?.costUsd).toBe(0.25);
  });

  it("doesn't repeat one that failed or touch its ticket, but does repeat one cut short", async () => {
    const { gh, store, daemon, learnt, clock, poll, failNext } = learner();
    await poll();
    gh.closedPulls = [closed(2, "ash/2-new", "2026-12-19T10:01:00Z")];
    clock.now = later(12 * 60);
    store.claim("o/r!2", clock.now);
    store.startUpTo(5, clock.now);
    daemon.recover();
    failNext();
    await poll();
    await poll();
    expect(learnt).toHaveLength(1);
    expect(store.ledger().map((r) => r.outcome)).toEqual(["abandoned", "failed"]);
    expect(gh.calls.filter((c) => c.startsWith("DELETE"))).toEqual([]);
  });

  it("can run beside the ticket with the same number", () => {
    expect(parseTicketKey("g/s/r!12")).toEqual({
      owner: "g/s",
      repo: "r",
      number: 12,
      key: "learn-12",
    });
    const s = new Store(":memory:");
    expect(s.claim("o/r#1", t0)).toBeDefined();
    expect(s.claim("o/r!1", t0)).toBeDefined();
  });
});

describe("what is waiting for a person", () => {
  it("lists plans, questions, pull requests and proposed rules, but not what a person has answered", async () => {
    const { gh, daemon } = setup(1, true);
    gh.add(1, ["ash:plan-review"]);
    gh.add(2, ["ash:needs-human", "ash:pr-open"]);
    gh.add(3, ["ash:pr-open"]);
    gh.add(4, ["ash:needs-human", "ash:go"]);
    gh.add(5, []);
    gh.openPrBranches.add("ash/2-two").add("ash/3-three").add("ash/rules");
    await daemon.poll();
    const waiting = daemon.status().waiting;
    expect(waiting.map((w) => w.key).sort()).toEqual(["o/r!999", "o/r#1", "o/r#2", "o/r#3"]);
    const by = (key: string) => waiting.find((w) => w.key === key);
    expect(by("o/r#1")?.why).toContain("Read the plan");
    expect(by("o/r#2")?.why).toContain("Ash stopped");
    expect(by("o/r#3")?.url).toBe("https://x/pull/ash/3-three");
    expect(by("o/r!999")?.why).toContain("rules");
  });

  it("drops a ticket as soon as Ash picks it up, and looks again within a minute", async () => {
    const { gh, daemon, clock } = setup(1, true);
    gh.add(1, ["ash:plan-review"]);
    await daemon.poll();
    expect(daemon.status().waiting).toHaveLength(1);
    gh.setLabels(1, ["ash:plan-review", "ash:go"]);
    await daemon.poll();
    expect(daemon.status().waiting).toEqual([]);
    gh.add(2, ["ash:needs-human"]);
    clock.now = new Date(clock.now.getTime() + 60_000);
    await daemon.poll();
    expect(daemon.status().waiting.map((w) => w.key)).toEqual(["o/r#2"]);
  });

  it("asks for nothing extra when there is no status page", async () => {
    const { gh, daemon } = setup(1);
    await daemon.poll();
    expect(gh.calls.filter((c) => c.includes("state=open&labels=ash%3Aplan-review"))).toEqual([]);
  });

  it("says why a released ticket can't start, until it can", async () => {
    const { gh, daemon, started } = setup(1, true);
    gh.add(1, []);
    gh.add(2, ["ash:go"]);
    gh.blockers.set(2, [1]);
    await daemon.poll();
    expect(daemon.status().held).toMatchObject([{ key: "o/r#2", why: "blocked by #1" }]);
    const blocker = gh.issues.get(1);
    if (blocker) blocker.state = "closed";
    await daemon.poll();
    expect(started).toEqual([2]);
    expect(daemon.status().held).toEqual([]);
  });

  it("keeps a project's last poll error until a poll works", async () => {
    const { gh, daemon } = setup(1, true);
    const list = gh.list.bind(gh);
    gh.list = () => Promise.reject(new Error("GitHub is down"));
    await daemon.poll();
    expect(daemon.status().problems).toEqual(["o/r: poll failed: GitHub is down"]);
    gh.list = list;
    await daemon.poll();
    expect(daemon.status().problems).toEqual([]);
  });

  it("keeps each run's title and address in the ledger", async () => {
    const { gh, daemon, store } = setup(1);
    gh.add(1, ["ash:go"]);
    await daemon.poll();
    expect(store.active()).toMatchObject([{ title: "Ticket 1", url: "https://x/1" }]);
  });
});
