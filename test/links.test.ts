import { describe, expect, it } from "vitest";
import { GitLab, GitLabHost } from "../src/gitlab/host.js";
import { GitHubHost } from "../src/github/host.js";
import type { GitHub } from "../src/github/client.js";
import { connect } from "../src/hosts/connect.js";
import { loadEpicTree } from "../src/hosts/epic.js";
import {
  blockersOf,
  epicOf,
  idOf,
  nameFrom,
  readLinks,
  whyWaiting,
  type Elsewhere,
} from "../src/hosts/links.js";
import type { Issue, Tracker } from "../src/hosts/types.js";
import { Linear, LinearTracker } from "../src/linear/host.js";
import { rounds } from "../src/tree/graph.js";
import { fail } from "node:assert";

/** Several trackers in memory, by name. */
class Places implements Elsewhere {
  gitlabUrl = "https://gitlab.com";
  private readonly trackers = new Map<string, Tracker>();
  readonly issues = new Map<string, Issue>();
  readonly blocked = new Map<string, string[]>();
  readonly parents = new Map<string, string>();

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

  private linked(from: string, id: string): Issue {
    const [tracker = ""] = id.split("#");
    const issue = this.issues.get(id) ?? fail(`no ${id}`);
    return tracker === from ? issue : { ...issue, tracker };
  }

  private make(name: string): Tracker {
    const team = /^linear:(.+)$/.exec(name)?.[1];
    const key = (n: number): string => `${name}#${String(n)}`;
    return {
      kind: team ? "linear" : name.startsWith("gitlab:") ? "gitlab" : "github",
      name,
      ticketName: (n: number) => (team ? `${team}-${String(n)}` : `#${String(n)}`),
      getIssue: (n: number) => {
        const issue = this.issues.get(key(n));
        return issue ? Promise.resolve(issue) : Promise.reject(new Error("404: Not Found"));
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

describe("links written in a description", () => {
  const places = new Places("acme/web", "gitlab:acme/web", "linear:WEB");
  const github = places.at("acme/web");
  const gitlab = places.at("gitlab:acme/web");
  const linear = places.at("linear:WEB");
  const names = (body: string, home: Tracker, url?: string): string[] =>
    readLinks(body, home, url).blockedBy.map((t) => `${t.tracker}#${String(t.number)}`);

  it("reads a Blocked by section, whatever the list looks like", () => {
    const body = [
      "Some text about #1.",
      "",
      "## Blocked by",
      "",
      "- acme/api#12: Return stock levels",
      "* [ ] #13",
      "1. [the design](https://github.com/acme/docs/issues/14)",
      "- <https://linear.app/acme/issue/OPS-15/a-title>, gitlab:acme/deep/thing#16 and linear:ops-17",
      "- None of the others, such as #18",
      "<!-- - #19 -->",
      "```",
      "- #20",
      "```",
      "",
      "### Notes",
      "",
      "- #21",
    ].join("\n");
    expect(names(body, github)).toEqual([
      "acme/api#12",
      "acme/web#13",
      "acme/docs#14",
      "linear:OPS#15",
      "gitlab:acme/deep/thing#16",
      "linear:OPS#17",
    ]);
    expect(names("**Blocked by** #3", github)).toEqual([]);
    expect(names("", github)).toEqual([]);
  });

  it("reads short names as the ticket's own tracker would", () => {
    const body =
      "# Blocked by:\n- acme/api#12\n- #3\n- OPS-4\n- [OPS-5](https://linear.app/a/issue/OPS-5/x)";
    expect(names(body, github)).toEqual(["acme/api#12", "acme/web#3", "linear:OPS#5"]);
    expect(names(body, gitlab)).toEqual([
      "gitlab:acme/api#12",
      "gitlab:acme/web#3",
      "linear:OPS#5",
    ]);
    expect(names(body, linear)).toEqual(["acme/api#12", "linear:OPS#4", "linear:OPS#5"]);
  });

  it("keeps another GitLab instance's tickets apart", () => {
    const body =
      "## Blocked by\n- https://git.example/acme/api/-/issues/7\n- https://gitlab.com/a/b/-/work_items/8";
    expect(names(body, gitlab, "https://git.example")).toEqual([
      "gitlab:acme/api#7",
      "https://gitlab.com/a/b#8",
    ]);
  });

  it("names a ticket as someone in another tracker would write it", () => {
    const t = { tracker: "gitlab:acme/api", number: 4 };
    expect(nameFrom(gitlab, t)).toBe("acme/api#4");
    expect(nameFrom(github, t)).toBe("gitlab:acme/api#4");
    expect(nameFrom(gitlab, { tracker: "GitLab:acme/WEB", number: 4 })).toBe("#4");
    expect(nameFrom(github, { tracker: "linear:OPS", number: 4 })).toBe("OPS-4");
  });
});

describe("what a ticket waits for", () => {
  it("counts its tracker's links and written ones once each, and says what it can't read", async () => {
    const p = new Places("acme/web", "acme/api", "linear:OPS");
    p.add("acme/api#1");
    p.add("linear:OPS#2", { state: "closed" });
    p.add("acme/api#3", { state: "closed" });
    const issue = p.add("acme/web#9", {
      body: "## Blocked by\n- ACME/api#1\n- linear:OPS-2\n- acme/secret#4\n- acme/web#9",
    });
    p.blocked.set("acme/web#9", ["acme/api#1", "acme/api#3"]);
    const blockers = await blockersOf(p.at("acme/web"), issue, p);
    expect(blockers.map((b) => [b.name, b.state])).toEqual([
      ["acme/api#1", "open"],
      ["acme/api#3", "closed"],
      ["OPS-2", "closed"],
      ["acme/secret#4", "unknown"],
    ]);
    expect(whyWaiting(blockers)).toBe(
      "blocked by acme/api#1; can't tell whether acme/secret#4 is done: Ash isn't signed in to acme/secret",
    );
    expect(whyWaiting(blockers.filter((b) => b.state === "closed"))).toBeUndefined();
  });

  it("waits when GitHub counts a blocker it doesn't show", async () => {
    const p = new Places("acme/web");
    p.add("acme/web#1", { state: "closed" });
    p.blocked.set("acme/web#2", ["acme/web#1"]);
    const with_ = (blocked_by: number, total_blocked_by: number) =>
      blockersOf(
        p.at("acme/web"),
        p.add("acme/web#2", { issue_dependencies_summary: { blocked_by, total_blocked_by } }),
      ).then(whyWaiting);
    expect(await with_(1, 2)).toContain("a repository Ash can't see");
    // A hidden one that is closed, and a count that lags behind the list, don't hold it back.
    expect(await with_(0, 2)).toBeUndefined();
    expect(await with_(1, 1)).toBeUndefined();
  });
});

describe("an epic across repositories", () => {
  it("draws tickets that share a number, their links, and one it can't read", async () => {
    const p = new Places("acme/web", "acme/api", "gitlab:acme/ops");
    p.add("acme/web#1", {
      title: "Online orders",
      body: "## Tickets\n- acme/api#2\n- gitlab:acme/ops#2\n- acme/gone#5",
    });
    p.add("acme/api#2", { state: "closed" });
    p.add("acme/web#2", {});
    p.add("gitlab:acme/ops#2", { body: "## Blocked by\n- https://github.com/acme/web/issues/2" });
    for (const id of ["acme/api#2", "acme/web#2"]) p.parents.set(id, "acme/web#1");
    p.blocked.set("acme/web#2", ["acme/api#2"]);
    const tree = await loadEpicTree(p.at("acme/web"), 1, p);
    expect(tree.tickets.map((t) => [t.key, t.status, t.blockedBy])).toEqual([
      ["acme/api#2", "done", []],
      ["#2", "ready", ["acme/api#2"]],
      ["gitlab:acme/ops#2", "blocked", ["#2"]],
      ["acme/gone#5", "blocked", []],
    ]);
    expect(rounds(tree).map((r) => r.length)).toEqual([2, 1, 1]);
  });

  it("finds a ticket's epic by the tracker's link, else by what it says", async () => {
    const p = new Places("acme/web", "acme/api", "gitlab:acme/ops");
    p.add("acme/web#1");
    const child = p.add("acme/api#2");
    p.parents.set("acme/api#2", "acme/web#1");
    const found = await epicOf(p.at("acme/api"), child, p);
    expect(found).toMatchObject({
      native: true,
      issue: { number: 1 },
      tracker: { name: "acme/web" },
    });
    const written = p.add("gitlab:acme/ops#3", {
      body: "Part of [web](https://github.com/acme/web/issues/1).\n\nText",
    });
    expect(await epicOf(p.at("gitlab:acme/ops"), written, p)).toMatchObject({
      native: false,
      tracker: { name: "acme/web" },
    });
    expect(await epicOf(p.at("acme/api"), p.add("acme/api#7"), p)).toBeUndefined();
  });
});

const json = (answer: (url: string, body: string) => unknown): typeof fetch =>
  ((url: string, init?: RequestInit) =>
    Promise.resolve(
      new Response(JSON.stringify(answer(url, (init?.body as string | undefined) ?? ""))),
    )) as typeof fetch;

describe("each tracker's own links", () => {
  it("says where GitHub's linked issues are", async () => {
    const row = (number: number, repo: string) => ({
      number,
      state: "open",
      labels: [],
      repository_url: `https://api.github.com/repos/${repo}`,
    });
    const gh = {
      list: () => Promise.resolve([row(1, "Acme/Web"), row(2, "acme/api")]),
    } as unknown as GitHub;
    const host = new GitHubHost(gh, { owner: "acme", name: "web" });
    const got = await host.blockedBy(9);
    expect(got.map((i) => nameFrom(host, idOf(host, i)))).toEqual(["#1", "acme/api#2"]);
  });

  it("reads GitLab blockers in other projects", async () => {
    const link = (iid: number, link_type: string, full: string) => ({
      iid,
      link_type,
      labels: [],
      state: "opened",
      references: { full },
    });
    const gl = new GitLab(
      "t",
      undefined,
      json(() => [
        link(1, "is_blocked_by", "acme/web#1"),
        link(2, "is_blocked_by", "acme/deep/api#2"),
        link(3, "relates_to", "acme/web#3"),
      ]),
    );
    const host = new GitLabHost(gl, "acme/web");
    const got = await host.blockedBy(9);
    expect(got.map((i) => nameFrom(host, idOf(host, i)))).toEqual(["#1", "acme/deep/api#2"]);
  });

  it("says how GitLab links tickets on each plan", async () => {
    const note = (plan?: string) =>
      new GitLabHost(
        new GitLab(
          "t",
          undefined,
          json((url) => (url.includes("/namespaces/") ? { plan } : { namespace: { id: 5 } })),
        ),
        "acme/web",
      ).linksNote();
    expect(await note("free")).toContain("free tier");
    expect(await note("premium")).toContain("own blocking links");
    expect(await note()).toContain("Premium and Ultimate");
  });

  const lnIssue = (identifier: string, labels: string[] = []) => ({
    id: identifier,
    identifier,
    number: Number(identifier.split("-")[1]),
    title: identifier,
    description: null,
    url: "u",
    state: { type: "started" },
    labels: { nodes: labels.map((name) => ({ id: name, name })) },
  });

  it("reads Linear blockers in other teams", async () => {
    const ln = new Linear(
      "k",
      "https://l",
      json(() => ({
        data: {
          issue: {
            inverseRelations: {
              nodes: [
                { type: "blocks", issue: lnIssue("WEB-1") },
                { type: "blocks", issue: lnIssue("OPS-2") },
                { type: "related", issue: lnIssue("OPS-3") },
              ],
            },
          },
        },
      })),
    );
    const t = new LinearTracker(ln, "web");
    expect((await t.blockedBy(9)).map((i) => nameFrom(t, idOf(t, i)))).toEqual(["WEB-1", "OPS-2"]);
  });

  it("shares a Linear team between repositories by label", async () => {
    const nodes = [
      lnIssue("WEB-1", ["ash:go", "acme/api"]),
      lnIssue("WEB-2", ["ash:go", "Acme/Web"]),
      lnIssue("WEB-3", ["ash:go"]),
    ];
    const ln = new Linear(
      "k",
      "https://l",
      json(() => ({ data: { issues: { nodes, pageInfo: { hasNextPage: false } } } })),
    );
    const all = ["acme/web", "acme/api"];
    const [web, api] = all.map(
      (project) => new LinearTracker(ln, "web", undefined, { project, all }),
    );
    const of = async (t?: LinearTracker) => (await t?.issuesWithLabel("ash:go")) ?? [];
    expect((await of(web)).map((i) => i.number)).toEqual([2, 3]);
    expect((await of(api)).map((i) => i.number)).toEqual([1]);
    const [two, three] = await of(web);
    expect(two && web?.whyNotOurs(two)).toBeUndefined();
    expect(three && web?.whyNotOurs(three)).toContain("label it with one of acme/web, acme/api");
  });
});

describe("signing in elsewhere", () => {
  const exec = () => Promise.reject(new Error("not used"));

  it("opens other trackers when needed, and says what is missing", async () => {
    const c = await connect([{ forge: "github", path: "acme/web" }], exec, {
      GITHUB_TOKEN: "t",
      LINEAR_API_KEY: "k",
    });
    const { elsewhere, tracker } = c.projects[0] ?? fail("no project");
    if (!elsewhere) return fail("nowhere else");
    expect(await elsewhere.open("Acme/Web")).toBe(tracker);
    const api = await elsewhere.open("acme/api");
    expect(api.name).toBe("acme/api");
    expect(await elsewhere.open("acme/api")).toBe(api);
    expect((await elsewhere.open("linear:OPS")).name).toBe("linear:OPS");
    await expect(elsewhere.open("gitlab:acme/ops")).rejects.toThrow(/GITLAB_TOKEN/);
    await expect(elsewhere.open("https://git.example/a/b")).rejects.toThrow(/isn't signed in/);
  });
});
