import { describe, expect, it } from "vitest";
import { GitHubError, type GitHub } from "../src/github/client.js";
import { GitHubHost } from "../src/github/host.js";
import { GitLab, GitLabHost, toConversation, toPull } from "../src/gitlab/host.js";
import { parseProject, parseTicket, projectName, splitPath } from "../src/hosts/resolve.js";
import { hideMarker, Linear, LinearTracker, showMarker } from "../src/linear/host.js";
import { isAshComment, latest, MARKERS } from "../src/run/phase.js";
import type { Exec } from "../src/util/exec.js";
import { basicAuth, withGitHeader } from "../src/util/git-auth.js";

type Call = { url: string; method: string; body: unknown; headers: Record<string, string> };

/** A fetch that answers from a list of handlers and records every call. */
function fakeFetch(answer: (c: Call) => unknown): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const f = ((url: string, init: RequestInit) => {
    const call: Call = {
      url,
      method: init.method ?? "GET",
      body: init.body ? JSON.parse(init.body as string) : undefined,
      headers: init.headers as Record<string, string>,
    };
    calls.push(call);
    return Promise.resolve(new Response(JSON.stringify(answer(call)), { status: 200 }));
  }) as unknown as typeof fetch;
  return { fetch: f, calls };
}

describe("naming projects and tickets", () => {
  it("reads GitHub, GitLab and Linear projects", () => {
    expect(parseProject("steview/ash")).toEqual({ forge: "github", path: "steview/ash" });
    expect(parseProject("gitlab:grp/sub/app")).toEqual({ forge: "gitlab", path: "grp/sub/app" });
    expect(parseProject("steview/ash@linear:ash")).toEqual({
      forge: "github",
      path: "steview/ash",
      tickets: { kind: "linear", key: "ASH" },
    });
    expect(projectName(parseProject("gitlab:g/a@linear:ENG"))).toBe("gitlab:g/a@linear:ENG");
    expect(() => parseProject("a/b/c")).toThrow(/owner\/name/);
    expect(parseProject("a/b@jira:x").tickets).toEqual({ kind: "jira", key: "X" });
    expect(projectName(parseProject("a/b@jira:x"))).toBe("a/b@jira:X");
    expect(() => parseProject("a/b@trello:X")).toThrow(
      /@linear:TEAM, @jira:PROJECT, @azure:organisation\/project or @files:folder/,
    );
  });

  it("reads tickets, including Linear's own names", () => {
    expect(parseTicket("steview/ash#12")).toEqual({
      project: { forge: "github", path: "steview/ash" },
      number: 12,
    });
    expect(parseTicket("gitlab:g/s/a#3").project.path).toBe("g/s/a");
    expect(parseTicket("linear:ASH-12", "gitlab:g/a")).toEqual({
      project: { forge: "gitlab", path: "g/a", tickets: { kind: "linear", key: "ASH" } },
      number: 12,
    });
    expect(() => parseTicket("linear:ASH-12")).toThrow(/--repo/);
    expect(() => parseTicket("linear:ASH-1", "o/r@linear:ENG")).toThrow(/names linear:ENG/);
    expect(parseTicket("jira:ASH-3", "o/r").project.tickets).toEqual({ kind: "jira", key: "ASH" });
    expect(() => parseTicket("jira:ASH-1", "o/r@linear:ASH")).toThrow(/names linear:ASH/);
    expect(() => parseTicket("o/r#1", "o/r")).toThrow(
      /only for a ticket in Linear, Jira or a file/,
    );
    expect(splitPath("g/s/a")).toEqual({ owner: "g/s", repo: "a" });
  });
});

describe("git sign-in", () => {
  it("stacks one extra header per site, in the environment only", async () => {
    const seen: NodeJS.ProcessEnv[] = [];
    const base: Exec = (_cmd, _args, opts = {}) => {
      seen.push(opts.env ?? {});
      return Promise.resolve({ code: 0, stdout: "", stderr: "", timedOut: false });
    };
    const both = withGitHeader(
      withGitHeader(base, "https://gitlab.com/", () => Promise.resolve(basicAuth("oauth2", "gl"))),
      "https://github.com/",
      () => Promise.resolve(basicAuth("x-access-token", "gh")),
    );
    await both("git", ["push"], { env: {} });
    await both("docker", ["ps"], { env: {} });
    expect(seen[0]).toMatchObject({
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
      GIT_CONFIG_KEY_1: "http.https://gitlab.com/.extraheader",
      GIT_CONFIG_VALUE_1: `AUTHORIZATION: basic ${Buffer.from("oauth2:gl").toString("base64")}`,
    });
    expect(seen[1]).toEqual({});
  });
});

describe("GitLab", () => {
  const mr = {
    iid: 4,
    web_url: "https://gitlab.com/g/a/-/merge_requests/4",
    title: "Draft: (#7) Thing",
    description: "body",
    draft: true,
    created_at: "2026-12-01T00:00:00Z",
    source_branch: "ash/7-thing",
    target_branch: "main",
    sha: "abc",
    diff_refs: { base_sha: "def" },
    has_conflicts: false,
    detailed_merge_status: "mergeable",
  };

  it("reads a merge request as a pull request, with conflicts and work in progress", () => {
    expect(toPull(mr)).toMatchObject({
      number: 4,
      draft: true,
      head: { ref: "ash/7-thing", sha: "abc" },
      base: { ref: "main", sha: "def" },
      mergeable: true,
    });
    expect(toPull({ ...mr, has_conflicts: true }).mergeable).toBe(false);
    expect(toPull({ ...mr, detailed_merge_status: "checking" }).mergeable).toBeNull();
  });

  it("splits notes into comments and comments on lines, leaving out system notes", () => {
    const author = { id: 1, username: "steven" };
    const c = toConversation(
      [
        {
          id: 3,
          body: "on a line",
          created_at: "3",
          system: false,
          type: "DiffNote",
          author,
          position: { new_path: "src/a.ts", new_line: 9 },
        },
        { id: 1, body: "assigned to @x", created_at: "1", system: true, author },
        { id: 2, body: "general", created_at: "2", system: false, type: null, author },
      ],
      mr.web_url,
    );
    expect(c.comments.map((x) => x.body)).toEqual(["general"]);
    expect(c.comments[0]?.html_url).toBe(`${mr.web_url}#note_2`);
    expect(c.lineComments).toMatchObject([
      { path: "src/a.ts", line: 9, user: { login: "steven" } },
    ]);
    expect(c.reviews).toEqual([]);
  });

  it("opens a draft by its title, and changes labels in one call", async () => {
    const { fetch, calls } = fakeFetch((call) =>
      call.url.endsWith("/merge_requests") ? mr : { iid: 7, labels: [] },
    );
    const host = new GitLabHost(new GitLab("tok", "https://gitlab.example/", fetch), "g/s/a");
    expect(host.cloneUrl).toBe("https://gitlab.example/g/s/a.git");
    await host.createPull({
      title: "(#7) Thing",
      head: "ash/7-thing",
      base: "main",
      body: "b",
      draft: true,
    });
    await host.setLabels(7, { add: ["ash:working"], remove: ["ash:go", "ash:needs-human"] });
    await host.setLabels(7, {});
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      url: "https://gitlab.example/api/v4/projects/g%2Fs%2Fa/merge_requests",
      method: "POST",
      body: { title: "Draft: (#7) Thing", source_branch: "ash/7-thing", target_branch: "main" },
      headers: { "private-token": "tok" },
    });
    expect(calls[1]).toMatchObject({
      method: "PUT",
      body: { add_labels: "ash:working", remove_labels: "ash:go,ash:needs-human" },
    });
  });
});

describe("Linear", () => {
  it("shows Ash's markers as text in Linear and hides them again on reading", () => {
    const body = `${MARKERS.plan}\n## Plan\n\nDo it.`;
    const shown = showMarker(body);
    expect(shown).not.toContain("<!--");
    expect(shown.startsWith("_[ash:plan]_\n")).toBe(true);
    expect(hideMarker(shown)).toBe(body);
    // Linear may rewrite the emphasis or escape the bracket.
    expect(hideMarker("*\\[ash:plan]*\n## Plan")).toBe(`${MARKERS.plan}\n## Plan`);
    expect(hideMarker("ash:plan is a word here")).toBe("ash:plan is a word here");
  });

  const issue = (n: number, labels: { id: string; name: string }[] = [], type = "started") => ({
    id: `uuid-${String(n)}`,
    identifier: `ASH-${String(n)}`,
    number: n,
    title: `Ticket ${String(n)}`,
    description: null,
    url: `https://linear.app/x/issue/ASH-${String(n)}`,
    state: { type },
    labels: { nodes: labels },
  });

  it("names tickets as Linear does and reads its comments as Ash's own", async () => {
    const { fetch, calls } = fakeFetch((call) => {
      const q = (call.body as { query: string }).query;
      if (q.includes("comments")) {
        return {
          data: {
            issue: {
              comments: {
                nodes: [
                  {
                    id: "c2",
                    body: "thanks",
                    createdAt: "2026-01-02",
                    url: "u2",
                    user: { displayName: "Steven", active: true, app: false },
                  },
                  {
                    id: "c1",
                    body: "_[ash:plan]_\nThe plan",
                    createdAt: "2026-01-01",
                    url: "u1",
                    user: { displayName: "Steven", active: true, app: false },
                  },
                ],
              },
            },
          },
        };
      }
      return { data: { issue: issue(12, [], "completed") } };
    });
    const t = new LinearTracker(new Linear("lin_key", "https://linear.test/graphql", fetch), "ash");
    expect(t.name).toBe("linear:ASH");
    expect(t.closingLine(12)).toBe("Closes ASH-12");
    expect((await t.getIssue(12)).state).toBe("closed");
    const comments = await t.listComments(12);
    expect(comments.map((c) => c.id)).toEqual(["c1", "c2"]);
    expect(comments[0] && isAshComment(comments[0])).toBe(true);
    expect(latest(comments, MARKERS.plan)?.id).toBe("c1");
    expect(calls[0]?.headers.authorization).toBe("lin_key");
    expect(calls[0]?.body).toMatchObject({ variables: { id: "ASH-12" } });
  });

  it("sets labels by rewriting the issue's label list once", async () => {
    const updates: unknown[] = [];
    const { fetch } = fakeFetch((call) => {
      const { query, variables } = call.body as {
        query: string;
        variables: Record<string, unknown>;
      };
      if (query.includes("teams")) return { data: { teams: { nodes: [{ id: "team-1" }] } } };
      if (query.includes("issueLabels")) {
        return {
          data: {
            issueLabels: {
              nodes: [
                { id: "L-go", name: "ash:go", team: null },
                { id: "L-working", name: "ash:working", team: { id: "team-1" } },
                { id: "L-other", name: "ash:working", team: { id: "team-2" } },
              ],
            },
          },
        };
      }
      if (query.includes("issueLabelCreate")) {
        return {
          data: {
            issueLabelCreate: {
              issueLabel: { id: `new-${(variables.input as { name: string }).name}` },
            },
          },
        };
      }
      if (query.includes("issueUpdate")) {
        updates.push(variables);
        return { data: { issueUpdate: { success: true } } };
      }
      return {
        data: {
          issue: issue(5, [
            { id: "L-go", name: "ash:go" },
            { id: "L-bug", name: "bug" },
          ]),
        },
      };
    });
    const t = new LinearTracker(new Linear("k", "https://linear.test/graphql", fetch), "ASH");
    await t.setLabels(5, { remove: ["ash:go"], add: ["ash:working"] });
    expect(updates).toEqual([{ id: "uuid-5", input: { labelIds: ["L-bug", "L-working"] } }]);
  });
});

describe("branch names", () => {
  it("names a Linear ticket's branch and run as Linear links them", async () => {
    const { runId } = await import("../src/naming.js");
    const { isTicketBranch } = await import("../src/hosts/types.js");
    const t = { owner: "steview", repo: "ash-sandbox", number: 12, key: "ash-12" };
    expect(runId(t)).toBe("steview-ash-sandbox-ash-12");
    expect(isTicketBranch("ash/ash-12-add-serving-sizes", "ash-12")).toBe(true);
    expect(isTicketBranch("ash/12-add-serving-sizes", "ash-12")).toBe(false);
    expect(isTicketBranch("ash/ash-12-x", 12)).toBe(false);
    const linear = new LinearTracker(new Linear("k"), "ASH");
    expect(linear.branchKey(12)).toBe("ash-12");
  });
});

describe("assigning tickets", () => {
  const github = (assigned: string[], self?: () => Promise<string>) => {
    const sent: unknown[] = [];
    const gh = {
      get: () => Promise.resolve({ login: "Ada" }),
      request: (_m: string, path: string, body: unknown) => {
        sent.push([path, body]);
        return Promise.resolve({ assignees: assigned.map((login) => ({ login })) });
      },
    } as unknown as GitHub;
    const host = new GitHubHost(gh, { owner: "o", name: "r" }, self ? { self } : {});
    return { host, sent };
  };

  it("assigns whoever Ash signs in as on GitHub, unless that is an App", async () => {
    const { host, sent } = github(["ada"]);
    expect(await host.assign(4, "me")).toBe("Ada");
    expect(sent).toEqual([["/repos/o/r/issues/4/assignees", { assignees: ["Ada"] }]]);
    const app = github(["bo"], () => Promise.resolve("ash[bot]")).host;
    await expect(app.assign(4, "me")).rejects.toThrow("Set assign to a person's GitHub name");
    expect(await app.assign(4, "bo")).toBe("bo");
  });

  it("notices when GitHub leaves someone out", async () => {
    await expect(github([]).host.assign(4, "stranger")).rejects.toThrow("didn't assign stranger");
  });

  it("finds people by name on GitLab and Linear", async () => {
    const gl = fakeFetch((c) =>
      c.url.includes("/users?")
        ? [{ id: 7, username: "bo" }]
        : { labels: [], assignees: [{ id: 7 }] },
    );
    expect(await new GitLabHost(new GitLab("t", undefined, gl.fetch), "g/a").assign(3, "bo")).toBe(
      "bo",
    );
    expect(gl.calls.at(-1)?.body).toEqual({ assignee_ids: [7] });

    const ln = fakeFetch((c) => {
      const { query } = c.body as { query: string };
      if (query.includes("viewer")) return { data: { viewer: { id: "u1", displayName: "ada" } } };
      if (query.includes("users(")) return { data: { users: { nodes: [] } } };
      return { data: { issue: { id: "i1" }, issueUpdate: { success: true } } };
    });
    const linear = new LinearTracker(new Linear("k", undefined, ln.fetch), "ASH");
    expect(await linear.assign(5, "me")).toBe("ada");
    expect(ln.calls.at(-1)?.body).toMatchObject({ variables: { input: { assigneeId: "u1" } } });
    await expect(linear.assign(5, "nobody")).rejects.toThrow("nobody");
  });
});

describe("reading a file on the default branch", () => {
  it("decodes it, and tells a missing one from other trouble", async () => {
    const host = (answer: () => Promise<unknown>) =>
      new GitHubHost({ get: answer } as unknown as GitHub, { owner: "o", name: "r" });
    const content = Buffer.from("base: café\n").toString("base64");
    expect(await host(() => Promise.resolve({ content })).readFile("a")).toBe("base: café\n");
    const failing = (status: number) =>
      host(() => Promise.reject(new GitHubError(status, "GET", "/x", "no"))).readFile("a");
    expect(await failing(404)).toBeUndefined();
    await expect(failing(500)).rejects.toThrow("500");
  });
});
