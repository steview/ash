import { describe, expect, it } from "vitest";
import { GitHubError, type GitHub } from "../src/github/client.js";
import { GitHubHost } from "../src/github/host.js";
import { GitLab, GitLabHost } from "../src/gitlab/host.js";
import { once, whyNotReleased, WriteAccess, type Act } from "../src/hosts/trust.js";
import { Linear, LinearTracker } from "../src/linear/host.js";
import { MARKERS } from "../src/run/phase.js";

const act = (minute: number, by: string, canWrite: boolean): Act => ({
  at: `2026-12-28T10:${String(minute).padStart(2, "0")}:00Z`,
  by,
  canWrite,
});
const owner = (minute: number): Act => act(minute, "owner", true);
const visitor = (minute: number): Act => act(minute, "visitor", false);

describe("whether a ticket is released", () => {
  const why = (released: Act[], written: Act[], go = true) =>
    whyNotReleased({ released, written }, go);

  it("is when someone who can write adds ash:go to a text they could read", () => {
    expect(why([owner(5)], [owner(1), owner(1)])).toBeUndefined();
    expect(why([owner(5)], [visitor(1), visitor(4)])).toBeUndefined();
  });

  it("isn't when the newest ash:go came from someone who can't, or nobody known", () => {
    expect(why([owner(5), visitor(7)], [owner(1)])).toContain("visitor added ash:go");
    expect(why([visitor(7), owner(8)], [owner(1)])).toBeUndefined();
    expect(why([], [owner(1)])).toContain("who added ash:go");
  });

  it("isn't when someone who can't write changed the text since, until it is released again", () => {
    expect(why([owner(5)], [owner(1), visitor(6)])).toContain("visitor");
    expect(why([owner(5)], [visitor(5), owner(1)])).toContain("visitor");
    expect(why([owner(5), owner(7)], [owner(1), visitor(6)])).toBeUndefined();
    expect(why([owner(5)], [owner(6), owner(6)])).toBeUndefined();
  });

  it("holds for work Ash starts by itself, where ash:go is long gone", () => {
    expect(why([owner(5)], [visitor(1)], false)).toBeUndefined();
    expect(why([owner(5)], [visitor(6)], false)).toContain("visitor");
    expect(why([owner(5), visitor(6)], [visitor(5)], false)).toContain("visitor");
    expect(why([], [visitor(1)], false)).toContain("visitor");
    expect(why([], [owner(1)], false)).toBeUndefined();
  });
});

describe("remembering who can write", () => {
  it("asks again after a few minutes, and after a failure", async () => {
    let now = 0;
    let asked = 0;
    let fail = true;
    const access = new WriteAccess(
      () => {
        asked += 1;
        return fail ? Promise.reject(new Error("down")) : Promise.resolve(true);
      },
      () => now,
    );
    await expect(access.has("a")).rejects.toThrow("down");
    fail = false;
    expect(await access.has("a")).toBe(true);
    expect(await access.has("a")).toBe(true);
    expect(asked).toBe(2);
    now = 6 * 60_000;
    await access.has("a");
    expect(asked).toBe(3);
  });

  it("asks once, unless asking failed", async () => {
    let asked = 0;
    const get = once(() => {
      asked += 1;
      return asked === 1 ? Promise.reject(new Error("down")) : Promise.resolve(asked);
    });
    await expect(get()).rejects.toThrow("down");
    expect([await get(), await get()]).toEqual([2, 2]);
  });
});

describe("GitHub", () => {
  const permissions: Record<string, string> = {
    owner: "admin",
    dev: "write",
    triager: "read",
    visitor: "read",
  };
  const by = (login: string | null) => (login ? { login } : null);

  function host(answers: Record<string, unknown>, self?: string) {
    const lines: string[] = [];
    const answer = <T>(path: string): Promise<T> => {
      const login = /\/collaborators\/([^/]+)\/permission$/.exec(path)?.[1];
      if (login) {
        const permission = permissions[decodeURIComponent(login)];
        if (!permission) return Promise.reject(new GitHubError(404, "GET", path, "not a user"));
        if (permission === "down")
          return Promise.reject(new GitHubError(500, "GET", path, "try later"));
        return Promise.resolve({ permission } as T);
      }
      const key = Object.keys(answers).find((k) => path.endsWith(k));
      if (!key) throw new Error(`unexpected ${path}`);
      return Promise.resolve(answers[key] as T);
    };
    const gh = {
      get: answer,
      list: answer,
      request: <T>(_m: string, path: string) => answer<T>(path),
    } as unknown as GitHub;
    return {
      lines,
      host: new GitHubHost(
        gh,
        { owner: "o", name: "r" },
        {
          log: (l) => lines.push(l),
          ...(self ? { self: () => Promise.resolve(self) } : {}),
        },
      ),
    };
  }

  it("keeps only what people who can write said on a ticket, and Ash's own", async () => {
    const plan = `${MARKERS.plan}\nThe plan`;
    const { host: h, lines } = host(
      {
        "/issues/5/comments": [
          { body: plan, user: by("Ash[bot]") },
          { body: plan, user: by("visitor") },
          { body: "Use grams", user: by("Owner") },
          { body: "And ounces", user: by("dev") },
          { body: "Me too", user: by("triager") },
          { body: "Coverage", user: by("coverage[bot]") },
          { body: "Gone", user: by(null) },
        ],
      },
      "ash[bot]",
    );
    permissions.Owner = "admin";
    expect((await h.listComments(5)).map((c) => c.user?.login)).toEqual([
      "Ash[bot]",
      "Owner",
      "dev",
    ]);
    expect(lines).toEqual([
      "o/r#5: left out 4 comments from people who can't write to the project: visitor, triager, coverage[bot], a deleted account",
    ]);
  });

  it("keeps only what they said on a pull request, wherever they said it", async () => {
    const said = (who: string) => ({ body: who, user: by(who) });
    const { host: h } = host({
      "/issues/7/comments": [said("visitor"), said("owner")],
      "/pulls/7/reviews": [said("visitor"), said("dev")],
      "/pulls/7/comments": [said("dev"), said("visitor")],
    });
    const c = await h.conversation(7);
    expect(c.comments.map((x) => x.body)).toEqual(["owner"]);
    expect(c.reviews.map((x) => x.body)).toEqual(["dev"]);
    expect(c.lineComments.map((x) => x.body)).toEqual(["dev"]);
  });

  it("stops rather than guess when GitHub can't say who can write", async () => {
    permissions.unsure = "down";
    const { host: h } = host({ "/issues/5/comments": [{ body: "x", user: by("unsure") }] });
    await expect(h.listComments(5)).rejects.toThrow("try later");
  });

  it("reads who released a ticket and who last wrote its title and description", async () => {
    const user = (login: string) => ({ __typename: "User", login });
    const issue = {
      createdAt: "1",
      author: user("visitor"),
      lastEditedAt: "4",
      editor: { __typename: "Bot", login: "ash" },
      timelineItems: {
        nodes: [
          { createdAt: "2", actor: user("owner"), label: { name: "ash:go" } },
          { createdAt: "2", actor: user("owner"), label: { name: "bug" } },
          { createdAt: "3", actor: user("dev") },
          { createdAt: "5", actor: null, label: { name: "ash:go" } },
        ],
      },
    };
    const { host: h } = host({ "/graphql": { data: { repository: { issue } } } }, "ash[bot]");
    expect(await h.history(5)).toEqual({
      released: [
        { at: "2", by: "owner", canWrite: true },
        { at: "5", by: "a deleted account", canWrite: false },
      ],
      written: [
        { at: "3", by: "dev", canWrite: true },
        { at: "4", by: "ash[bot]", canWrite: true },
      ],
    });
    issue.lastEditedAt = null as unknown as string;
    issue.timelineItems.nodes = [];
    expect((await h.history(5)).written.map((w) => [w.at, w.by])).toEqual([
      ["1", "visitor"],
      ["1", "visitor"],
    ]);
    const { host: broken } = host({ "/graphql": { errors: [{ message: "no access" }] } });
    await expect(broken.history(5)).rejects.toThrow("no access");
  });

  it("says when a pull request comes from a fork", async () => {
    const pull = (full_name: string) => ({ head: { ref: "ash/5-x", repo: { full_name } } });
    const { host: h } = host({ "/pulls/1": pull("O/r"), "/pulls/2": pull("visitor/r") });
    expect((await h.getPull(1)).fork).toBe(false);
    expect((await h.getPull(2)).fork).toBe(true);
  });
});

describe("GitLab", () => {
  const people = {
    dev: { id: 1, username: "dev" },
    reporter: { id: 2, username: "reporter" },
    visitor: { id: 3, username: "visitor" },
    ash: { id: 4, username: "ash" },
    blocked: { id: 5, username: "blocked" },
  };
  const levels: Record<string, object> = {
    "1": { access_level: 30, state: "active" },
    "2": { access_level: 20, state: "active" },
    "5": { access_level: 40, state: "blocked" },
  };
  const note = (body: string, author: object | null, created_at = "2", system = false) => ({
    id: 1,
    body,
    author,
    created_at,
    system,
  });
  const mr = (source: number) => ({
    iid: source,
    web_url: "u",
    source_branch: "ash/7-x",
    source_project_id: source,
    target_project_id: 1,
  });

  function host(answers: Record<string, unknown>) {
    const lines: string[] = [];
    const f = ((url: string) => {
      const path = url.split("?")[0] ?? "";
      const id = /\/members\/all\/(\d+)$/.exec(path)?.[1];
      const key = Object.keys(answers).find((k) => path.endsWith(k));
      const body = id ? levels[id] : path.endsWith("/user") ? people.ash : key && answers[key];
      return Promise.resolve(
        new Response(JSON.stringify(body ?? {}), { status: body ? 200 : 404 }),
      );
    }) as unknown as typeof fetch;
    const h = new GitLabHost(new GitLab("t", "https://gl.test", f), "g/a", (l) => lines.push(l));
    return { host: h, lines };
  }

  it("listens to active members who can push, and to itself", async () => {
    const notes = Object.values(people).map((p) => note(p.username, p));
    const answers = { "/issues/7": { web_url: "u" }, "/merge_requests/8": { web_url: "u" } };
    const { host: h, lines } = host({
      ...answers,
      "/issues/7/notes": [...notes, note("changed the description", people.visitor, "3", true)],
      "/merge_requests/8/notes": notes,
    });
    expect((await h.listComments(7)).map((c) => c.body)).toEqual(["dev", "ash"]);
    expect((await h.conversation(8)).comments.map((c) => c.body)).toEqual(["dev", "ash"]);
    expect(lines[0]).toBe(
      "gitlab:g/a#7: left out 3 comments from people who can't write to the project: reporter, visitor, blocked",
    );
    expect(lines[1]).toContain("gitlab:g/a!8: left out 3");
  });

  it("reads who released a ticket and who last wrote it from GitLab's own notes", async () => {
    const go = (action: string, user: object, created_at: string) => ({
      action,
      user,
      created_at,
      label: { name: "ash:go" },
    });
    const { host: h } = host({
      "/issues/7": { web_url: "u", created_at: "1", author: people.visitor },
      "/issues/7/notes": [
        note("changed the description", people.visitor, "2", true),
        note("changed the description", people.dev, "3", true),
        note("changed title from **a** to **b**", people.dev, "4", false),
      ],
      "/issues/7/resource_label_events": [
        go("add", people.dev, "5"),
        go("remove", people.ash, "6"),
        go("add", people.reporter, "7"),
        { action: "add", user: people.dev, created_at: "8", label: null },
      ],
    });
    expect(await h.history(7)).toEqual({
      released: [
        { at: "5", by: "dev", canWrite: true },
        { at: "7", by: "reporter", canWrite: false },
      ],
      written: [
        { at: "1", by: "visitor", canWrite: false },
        { at: "3", by: "dev", canWrite: true },
      ],
    });
  });

  it("leaves merge requests from forks out of the open ones", async () => {
    const { host: h } = host({ "/merge_requests": [mr(1), mr(9)], "/merge_requests/9": mr(9) });
    expect((await h.openPulls()).map((p) => p.number)).toEqual([1]);
    expect((await h.getPull(9)).fork).toBe(true);
  });
});

describe("Linear", () => {
  const person = { displayName: "Dev", active: true, app: false };
  const tracker = (issue: object, lines: string[] = []) => {
    const f = (() =>
      Promise.resolve(
        new Response(JSON.stringify({ data: { issue } }), { status: 200 }),
      )) as unknown as typeof fetch;
    return new LinearTracker(new Linear("k", "https://ln.test", f), "ASH", (l) => lines.push(l));
  };

  it("leaves out comments that came from outside the workspace, apps and past members", async () => {
    const said = (id: string, user: object | null, botActor: object | null = null) => ({
      id,
      body: id,
      createdAt: id,
      url: "u",
      user,
      botActor,
    });
    const lines: string[] = [];
    const nodes = [
      said("1", person),
      said("2", null),
      said("3", { ...person, displayName: "Agent", app: true }),
      said("4", { ...person, displayName: "Past", active: false }),
      said("5", person, { name: "GitHub" }),
    ];
    const t = tracker({ comments: { nodes } }, lines);
    expect((await t.listComments(1)).map((c) => c.id)).toEqual(["1"]);
    expect(lines[0]).toContain("ASH-1: left out 4 comments");
    expect(lines[0]).toContain("someone outside Linear, Agent, Past, GitHub");
  });

  const entry = (at: string, actor: object | null, change: object) => ({
    createdAt: at,
    updatedAt: at,
    actor,
    botActor: null,
    addedLabels: null,
    updatedDescription: null,
    toTitle: null,
    ...change,
  });
  const issue = (creator: object | null, nodes: object[]) => ({
    createdAt: "1",
    creator,
    botActor: null,
    history: { nodes, pageInfo: { hasNextPage: false, endCursor: null } },
  });

  it("reads who released a ticket and who last wrote it, whatever order it comes in", async () => {
    const t = tracker(
      issue(person, [
        entry("5", null, { updatedDescription: true, updatedAt: "6" }),
        entry("4", person, { addedLabels: [{ name: "ash:go" }] }),
        entry("3", person, { updatedDescription: true }),
        entry("2", person, { toTitle: "New" }),
      ]),
    );
    expect(await t.history(1)).toEqual({
      released: [{ at: "4", by: "Dev", canWrite: true }],
      written: [
        { at: "2", by: "Dev", canWrite: true },
        { at: "6", by: "someone outside Linear", canWrite: false },
      ],
    });
  });

  it("counts a label from the ticket's creation as its creator's", async () => {
    expect((await tracker(issue(person, [])).history(1)).released[0]?.canWrite).toBe(true);
    expect((await tracker(issue(null, [])).history(1)).released[0]?.canWrite).toBe(false);
  });
});
