import { fail } from "node:assert";
import type { Elsewhere, TicketId } from "../src/hosts/links.js";
import type { Issue, NewIssue, Tracker } from "../src/hosts/types.js";

/** A ticket's web address, as its tracker would give it. */
const address = (name: string, n: number): string => {
  const [, kind, path = name] = /^(\w+):(.+)$/.exec(name) ?? [];
  if (kind === "linear") return `https://linear.app/acme/issue/${path}-${String(n)}/a-title`;
  if (kind === "jira") return `https://acme.atlassian.net/browse/${path}-${String(n)}`;
  if (kind === "gitlab") return `https://gitlab.com/${path}/-/issues/${String(n)}`;
  return `https://github.com/${path}/issues/${String(n)}`;
};

/** Several trackers in memory, by name. */
export class Places implements Elsewhere {
  gitlabUrl = "https://gitlab.com";
  jiraUrl = "https://acme.atlassian.net";
  private readonly trackers = new Map<string, Tracker>();
  readonly issues = new Map<string, Issue>();
  readonly blocked = new Map<string, string[]>();
  readonly parents = new Map<string, string>();
  /** Trackers that can't link tickets themselves, as on GitLab's free tier. */
  readonly noLinks = new Set<string>();
  /** Makes the next ticket with this title fail. */
  failOn: string | undefined;
  readonly writes: string[] = [];

  constructor(...names: string[]) {
    for (const name of names) this.trackers.set(name, this.make(name));
  }

  at(name: string): Tracker {
    return this.trackers.get(name) ?? fail(`no ${name}`);
  }

  open(name: string): Promise<Tracker> {
    const t = [...this.trackers].find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];
    return t ? Promise.resolve(t) : Promise.reject(new Error(`Ash isn't signed in to ${name}`));
  }

  /** Adds `name#n`. */
  add(id: string, over: Partial<Issue> = {}): Issue {
    const number = Number(id.split("#")[1]);
    const issue: Issue = {
      number,
      title: `Ticket ${id}`,
      body: "",
      state: "open",
      html_url: `https://x/${id}`,
      labels: [],
      ...over,
    };
    this.issues.set(id, issue);
    return issue;
  }

  /** Who wrote every ticket. */
  writers = ["o"];

  private of(name: string): Issue[] {
    return [...this.issues].filter(([k]) => k.startsWith(`${name}#`)).map(([, i]) => i);
  }

  private canLink(a: string, b: string): boolean {
    const kind = (n: string): string => /^(\w+):/.exec(n)?.[1] ?? "github";
    return kind(a) === kind(b) && !this.noLinks.has(a);
  }

  private linked(from: string, id: string): Issue {
    const [tracker = ""] = id.split("#");
    const issue = this.issues.get(id) ?? fail(`no ${id}`);
    return tracker === from ? issue : { ...issue, tracker };
  }

  private make(name: string): Tracker {
    const [, keyed, team] = /^(linear|jira):(.+)$/.exec(name) ?? [];
    const key = (n: number): string => `${name}#${String(n)}`;
    return {
      kind: keyed ? (keyed as "linear" | "jira") : name.startsWith("gitlab:") ? "gitlab" : "github",
      name,
      ticketName: (n: number) => (team ? `${team}-${String(n)}` : `#${String(n)}`),
      getIssue: (n: number) => {
        const issue = this.issues.get(key(n));
        return issue ? Promise.resolve(issue) : Promise.reject(new Error("404: Not Found"));
      },
      ensureLabels: () => Promise.resolve(),
      history: () =>
        Promise.resolve({
          released: [],
          written: this.writers.map((by) => ({ at: "2026-12-29T10:00:00Z", by, canWrite: true })),
        }),
      openIssues: () => Promise.resolve(this.of(name).filter((i) => i.state === "open")),
      issuesWithLabel: (label: string) =>
        Promise.resolve(this.of(name).filter((i) => i.labels.some((l) => l.name === label))),
      createIssue: (issue: NewIssue) => {
        if (this.failOn === issue.title) {
          this.failOn = undefined;
          return Promise.reject(new Error("502 Bad Gateway"));
        }
        const n = Math.max(0, ...this.of(name).map((i) => i.number)) + 1;
        this.writes.push(`create ${key(n)}`);
        return Promise.resolve(
          this.add(key(n), {
            title: issue.title,
            body: issue.body,
            labels: issue.labels.map((l) => ({ name: l })),
            html_url: address(name, n),
          }),
        );
      },
      setBody: (n: number, body: string) => {
        this.writes.push(`body ${key(n)}`);
        const issue = this.issues.get(key(n)) ?? fail(key(n));
        this.issues.set(key(n), { ...issue, body });
        return Promise.resolve();
      },
      addBlocker: (n: number, b: TicketId) => {
        if (!this.canLink(name, b.tracker)) return Promise.resolve(false);
        const all = this.blocked.get(key(n)) ?? [];
        this.blocked.set(key(n), [...all, `${b.tracker}#${String(b.number)}`]);
        return Promise.resolve(true);
      },
      addToEpic: (n: number, t: TicketId) => {
        if (!this.canLink(name, t.tracker)) return Promise.resolve(false);
        this.parents.set(`${t.tracker}#${String(t.number)}`, key(n));
        return Promise.resolve(true);
      },
      blockedBy: (n: number) =>
        Promise.resolve((this.blocked.get(key(n)) ?? []).map((id) => this.linked(name, id))),
      subIssues: (n: number) =>
        Promise.resolve(
          [...this.parents].filter(([, p]) => p === key(n)).map(([c]) => this.linked(name, c)),
        ),
      parentIssue: (n: number) => {
        const p = this.parents.get(key(n));
        return Promise.resolve(p ? this.linked(name, p) : undefined);
      },
    } as unknown as Tracker;
  }
}
