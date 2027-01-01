import { describe, expect, it } from "vitest";
import { GitLab, GitLabHost } from "../src/gitlab/host.js";
import { GitHubHost } from "../src/github/host.js";
import { GitHubError, type GitHub } from "../src/github/client.js";
import { connect } from "../src/hosts/connect.js";
import { loadEpicTree } from "../src/hosts/epic.js";
import {
  blockersOf,
  epicOf,
  idOf,
  nameFrom,
  readLinks,
  refFrom,
  whyWaiting,
  type Sites,
} from "../src/hosts/links.js";
import type { Tracker } from "../src/hosts/types.js";
import { Places } from "./fake-trackers.js";
import { Linear, LinearTracker } from "../src/linear/host.js";
import { rounds } from "../src/tree/graph.js";
import { fail } from "node:assert";

describe("links written in a description", () => {
  const places = new Places("acme/web", "gitlab:acme/web", "linear:WEB", "jira:WEB");
  const jira = places.at("jira:WEB");
  const github = places.at("acme/web");
  const gitlab = places.at("gitlab:acme/web");
  const linear = places.at("linear:WEB");
  const names = (body: string, home: Tracker, sites?: Sites): string[] =>
    readLinks(body, home, sites).blockedBy.map((t) => `${t.tracker}#${String(t.number)}`);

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
    expect(names(body, jira)).toEqual(["acme/api#12", "jira:OPS#4", "linear:OPS#5"]);
  });

  it("reads Jira's names, and addresses on the site Ash signs in to", () => {
    const body = [
      "## Blocked by",
      "- jira:ops-1",
      "- https://acme.atlassian.net/browse/OPS-2?focusedCommentId=3, and #4",
      "- [OPS-5](https://other.atlassian.net/browse/OPS-5)",
    ].join("\n");
    const other = "https://other.atlassian.net/browse/OPS#5";
    expect(names(body, github, { jiraUrl: "https://acme.atlassian.net" })).toEqual([
      "jira:OPS#1",
      "jira:OPS#2",
      "acme/web#4",
      other,
    ]);
    expect(names(body, jira)).toEqual([
      "jira:OPS#1",
      "https://acme.atlassian.net/browse/OPS#2",
      other,
    ]);
    expect(nameFrom(github, { tracker: "jira:OPS", number: 4 })).toBe("OPS-4");
    expect(refFrom(jira, { tracker: "jira:OPS", number: 4 }, "u")).toBe("OPS-4");
    expect(refFrom(linear, { tracker: "jira:OPS", number: 4 }, "u")).toBe("u");
  });

  it("keeps another GitLab instance's tickets apart", () => {
    const body =
      "## Blocked by\n- https://git.example/acme/api/-/issues/7\n- https://gitlab.com/a/b/-/work_items/8";
    expect(names(body, gitlab, { gitlabUrl: "https://git.example" })).toEqual([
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
      issue: { number: 1 },
      tracker: { name: "acme/web" },
    });
    const written = p.add("gitlab:acme/ops#3", {
      body: "Part of [web](https://github.com/acme/web/issues/1).\n\nText",
    });
    expect(await epicOf(p.at("gitlab:acme/ops"), written, p)).toMatchObject({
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

describe("making tickets and links", () => {
  it("asks GitHub by id, and says when it can't link", async () => {
    const calls: unknown[] = [];
    let refuse: GitHubError | undefined;
    const gh = {
      get: (path: string) => Promise.resolve({ id: path === "/repos/acme/api/issues/7" ? 70 : 0 }),
      request: (method: string, path: string, body: unknown) => {
        calls.push([method, path, body]);
        return refuse ? Promise.reject(refuse) : Promise.resolve({ number: 3, html_url: "u" });
      },
    } as unknown as GitHub;
    const host = new GitHubHost(gh, { owner: "acme", name: "web" });
    const api = { tracker: "acme/api", number: 7 };
    await host.createIssue({ title: "T", body: "B", labels: ["ash:epic"] });
    expect(await host.addBlocker(3, api)).toBe(true);
    expect(await host.addToEpic(1, api)).toBe(true);
    expect(await host.addBlocker(3, { tracker: "linear:OPS", number: 7 })).toBe(false);
    const base = "/repos/acme/web/issues";
    expect(calls).toEqual([
      ["POST", base, { title: "T", body: "B", labels: ["ash:epic"] }],
      ["POST", `${base}/3/dependencies/blocked_by`, { issue_id: 70 }],
      ["POST", `${base}/1/sub_issues`, { sub_issue_id: 70 }],
    ]);
    refuse = new GitHubError(422, "POST", "x", "too many sub-issues");
    expect(await host.addToEpic(1, api)).toBe(false);
    refuse = new GitHubError(403, "POST", "x", "You have exceeded a secondary rate limit");
    await expect(host.addToEpic(1, api)).rejects.toThrow(/rate limit/);
  });

  it("falls back to a plain link on GitLab's free tier", async () => {
    const calls: string[] = [];
    const reply = (url: string): Response => {
      calls.push(url.replace(/^.*\/projects\//, ""));
      return url.includes("is_blocked_by")
        ? new Response("Blocked issues not available for current license", { status: 403 })
        : new Response("{}", { status: 201 });
    };
    const fetchFn = ((url: string) => Promise.resolve(reply(url))) as typeof fetch;
    const host = new GitLabHost(new GitLab("t", undefined, fetchFn), "acme/web");
    expect(await host.addBlocker(3, { tracker: "gitlab:acme/api", number: 7 })).toBe(false);
    expect(await host.addToEpic(1, { tracker: "acme/api", number: 7 })).toBe(false);
    const link = "acme%2Fweb/issues/3/links?target_project_id=acme%2Fapi&target_issue_iid=7";
    expect(calls).toEqual([`${link}&link_type=is_blocked_by`, `${link}&link_type=relates_to`]);
  });

  it("makes Linear tickets, labels and links across teams", async () => {
    const sent: unknown[] = [];
    const ln = new Linear(
      "k",
      "https://l",
      json((_url, body) => {
        const { query, variables } = JSON.parse(body) as {
          query: string;
          variables: { id?: string; input?: unknown };
        };
        if (query.startsWith("mutation")) sent.push(variables);
        if (query.includes("teams(")) return { data: { teams: { nodes: [{ id: "team" }] } } };
        if (query.includes("issueLabels(")) return { data: { issueLabels: { nodes: [] } } };
        if (query.includes("issueLabelCreate"))
          return { data: { issueLabelCreate: { issueLabel: { id: "label" } } } };
        if (query.includes("issueCreate"))
          return { data: { issueCreate: { issue: lnIssue("WEB-5") } } };
        return { data: { issue: lnIssue(variables.id ?? "") } };
      }),
    );
    const t = new LinearTracker(ln, "web");
    const made = await t.createIssue({ title: "T", body: "B", labels: ["acme/web"] });
    expect(made.number).toBe(5);
    expect(await t.addBlocker(5, { tracker: "linear:OPS", number: 2 })).toBe(true);
    expect(await t.addToEpic(1, { tracker: "linear:OPS", number: 2 })).toBe(true);
    expect(await t.addToEpic(1, { tracker: "acme/api", number: 2 })).toBe(false);
    expect(sent).toEqual([
      { input: { name: "acme/web", teamId: "team" } },
      { input: { teamId: "team", title: "T", description: "B", labelIds: ["label"] } },
      { input: { issueId: "OPS-2", relatedIssueId: "WEB-5", type: "blocks" } },
      { id: "OPS-2", input: { parentId: "WEB-1" } },
    ]);
  });
});

describe("whose project it is", () => {
  it("asks GitHub and GitLab what Ash's sign-in may do", async () => {
    const github = (push: boolean) =>
      new GitHubHost(
        { get: () => Promise.resolve({ permissions: { push } }) } as unknown as GitHub,
        {
          owner: "a",
          name: "b",
        },
      ).ours();
    expect([await github(true), await github(false)]).toEqual([true, false]);
    const gitlab = (permissions: unknown) =>
      new GitLabHost(
        new GitLab(
          "t",
          undefined,
          json(() => ({ permissions })),
        ),
        "a/b",
      ).ours();
    expect(await gitlab({ project_access: null, group_access: { access_level: 30 } })).toBe(true);
    expect(await gitlab({ project_access: { access_level: 20 }, group_access: null })).toBe(false);
    expect(await gitlab(undefined)).toBe(false);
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
