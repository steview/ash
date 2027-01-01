import { fail } from "node:assert";
import { describe, expect, it } from "vitest";
import { connect } from "../src/hosts/connect.js";
import { refreshEpicTree } from "../src/hosts/epic.js";
import { idOf, nameFrom } from "../src/hosts/links.js";
import { parseProject } from "../src/hosts/resolve.js";
import {
  fromMarkdown,
  keepBlocks,
  sizeOf,
  splitDoc,
  toMarkdown,
  type Node,
} from "../src/jira/adf.js";
import { Jira, jiraSite, JiraTracker } from "../src/jira/host.js";
import { isAshComment, latest, MARKERS } from "../src/run/phase.js";
import { planText } from "../src/run/run.js";
import { FakeJira, person } from "./fake-jira.js";

const again = (text: string): string | null => toMarkdown(fromMarkdown(text));
const text = (t: string, ...marks: string[]): Node => ({
  type: "text",
  text: t,
  ...(marks.length ? { marks: marks.map((type) => ({ type })) } : {}),
});
const para = (...content: Node[]): Node => ({ type: "paragraph", content });
const doc = (...content: Node[]): Node => ({ type: "doc", content });

describe("Markdown in Jira", () => {
  it("comes back as it was written", () => {
    const same = [
      "# One\n\n## Two",
      "Some **bold**, _leaning_, ~~gone~~ and `code` words, and a [link](https://a.example/b).",
      "https://a.example/b",
      "- one\n- two\n  - deeper\n    - deepest\n- three",
      "3. three\n4. four\n   - inside",
      "- [ ] to do\n- [x] done `now`",
      "- [ ] to do\n  - with more\n- [x] done",
      "- item\n\n  ```ts\n  const a = 1;\n\n  const b = 2;\n  ```\n- next",
      "````md\n```\nnested\n```\n````",
      "> quoted\n>\n> - list",
      "---",
      "| a | b |\n| --- | --- |\n| 1 \\| 2 | **x** |",
      "<details><summary>More</summary>\n\nInside\n\n- a\n\n</details>\n\nAfter",
      "one  \ntwo",
      "``a`b``",
    ];
    for (const s of same) expect(again(s)).toBe(s);
  });

  it("keeps Ash's markers, which Jira can't hide, and no other HTML comment", () => {
    const plan = `${MARKERS.plan}\n## Plan\n\nDo it.\n\n---\n_Approve it._`;
    const sent = fromMarkdown(plan);
    expect(sent.content[0]).toEqual(para(text("[ash:plan]", "em")));
    const body = toMarkdown(sent) ?? "";
    const comment = { id: 1, body, created_at: "", html_url: "", user: null };
    expect(isAshComment(comment)).toBe(true);
    expect(planText(comment)).toBe("## Plan\n\nDo it.\n");
    expect(again("<!-- a note to self -->\nText")).toBe("Text");
    expect(again("The word [ash:plan] in a line")).toBe("The word [ash:plan] in a line");
  });

  it("only makes what Jira accepts", () => {
    const types = (d: Node): string[] => [d.type, ...(d.content ?? []).flatMap(types)];
    // A quote can't hold a heading, nor a list a quote or a table.
    expect(types(fromMarkdown("> # Title"))).toEqual(["doc", "blockquote", "paragraph", "text"]);
    const item = fromMarkdown("- > quoted\n- | a |\n  |---|\n  | 1 |");
    expect(types(item)).not.toContain("blockquote");
    expect(types(item)).not.toContain("table");
    // Code takes no other style than a link, and an address must be one.
    expect(fromMarkdown("**`x`** [a](docs/b.md)").content[0]?.content).toEqual([
      text("x", "code"),
      text(" "),
      text("a"),
      text(" (docs/b.md)"),
    ]);
    expect(fromMarkdown("").content).toEqual([]);
    expect(
      fromMarkdown("a &amp; b &lt;c&gt;")
        .content[0]?.content?.map((n) => n.text)
        .join(""),
    ).toBe("a & b <c>");
  });

  it("reads what people put in with Jira's editor", () => {
    const d = doc(
      para({ type: "mention", attrs: { id: "1", text: "@Ada" } }, text(" see ")),
      para({ type: "inlineCard", attrs: { url: "https://x.example" } }),
      { type: "panel", attrs: { panelType: "info" }, content: [para(text("Careful"))] },
      { type: "mediaSingle", content: [{ type: "media", attrs: { id: "9", alt: "shot.png" } }] },
      para(text("bold ", "strong"), text("plain")),
      { type: "somethingNew" },
    );
    expect(toMarkdown(d)).toBe(
      "@Ada see\n\nhttps://x.example\n\n> Careful\n\n[attachment: shot.png]\n\n**bold** plain\n\n[somethingNew]",
    );
    expect(toMarkdown(null)).toBeNull();
    expect(toMarkdown(doc(para()))).toBeNull();
  });

  it("keeps the blocks that didn't change, with what Markdown can't say", () => {
    const shot = { type: "mediaSingle", content: [{ type: "media", attrs: { id: "9" } }] };
    const ask = para({ type: "mention", attrs: { id: "1", text: "@Ada" } });
    const before = doc(shot, ask, para(text("old")));
    const next = keepBlocks(before, fromMarkdown(`${toMarkdown(before) ?? ""}\n\nnew`));
    expect(next.content).toEqual([shot, ask, para(text("old")), para(text("new"))]);
  });

  it("splits what is too long, and loses nothing", () => {
    const words = Array.from({ length: 900 }, (_, i) => `word${String(i)}`).join(" ");
    const lines = Array.from({ length: 300 }, (_, i) => `line ${String(i)}`).join("\n");
    const long = `## Start\n\n${words}\n\n\`\`\`\n${lines}\n\`\`\`\n\n- a\n- b`;
    const parts = splitDoc(fromMarkdown(long), 2000, "ash:more");
    expect(parts.length).toBeGreaterThan(3);
    for (const p of parts) expect(sizeOf(p.content)).toBeLessThanOrEqual(2000);
    for (const p of parts.slice(1)) expect(toMarkdown(p)).toMatch(/^<!-- ash:more -->\n/);
    const short = fromMarkdown(Array<string>(900).fill("**a** `b`").join("\n\n"));
    expect(splitDoc(short, 2000, "ash:more").length).toBeGreaterThan(1);
    const all = parts.map((p) => toMarkdown(p)).join("\n");
    expect(all.match(/word\d+/g)).toHaveLength(900);
    expect(all.match(/line \d+/g)).toHaveLength(300);
    expect(splitDoc(fromMarkdown("short"), 2000, "ash:more")).toHaveLength(1);
  });
});

const setup = (sharing?: { project: string; all: string[] }) => {
  const jira = new FakeJira();
  const lines: string[] = [];
  const client = new Jira("https://acme.atlassian.net", "a@example.com", "secret", jira.fetch);
  const tracker = new JiraTracker(client, "ash", (l) => lines.push(l), sharing);
  return { jira, tracker, lines };
};

describe("Jira", () => {
  it("takes a site's address however it is typed, but never without TLS", () => {
    expect(jiraSite("acme.atlassian.net")).toBe("https://acme.atlassian.net");
    expect(jiraSite("https://acme.atlassian.net/jira/projects")).toBe("https://acme.atlassian.net");
    expect(() => jiraSite("http://acme.atlassian.net")).toThrow(/JIRA_URL must be/);
  });

  it("names tickets as Jira does, and says why one was closed", async () => {
    const { jira, tracker } = setup();
    const done = { name: "Done", statusCategory: { key: "done" } };
    jira.add("ASH-1", { labels: ["bug"], assignee: person("dev") });
    jira.add("ASH-2", { status: done, resolution: { name: "Won't Do" } });
    jira.add("ASH-3", { status: done, resolution: { name: "Done" } });
    expect([tracker.name, tracker.branchKey(1), tracker.closingLine(1)]).toEqual([
      "jira:ASH",
      "ash-1",
      "Closes ASH-1",
    ]);
    expect(await tracker.getIssue(1)).toEqual({
      number: 1,
      title: "Ticket ASH-1",
      body: null,
      state: "open",
      html_url: "https://acme.atlassian.net/browse/ASH-1",
      labels: [{ name: "bug" }],
      state_reason: null,
      assignees: [{ login: "DEV" }],
    });
    expect(await tracker.getIssue(2)).toMatchObject({
      state: "closed",
      state_reason: "not_planned",
    });
    expect((await tracker.getIssue(3)).state_reason).toBeNull();
    await expect(tracker.getIssue(9)).rejects.toThrow("404: Issue does not exist");
  });

  it("says where a ticket went, when it was moved to another project", async () => {
    const { jira, tracker } = setup();
    jira.issues.set("ASH-1", jira.add("OPS-7"));
    await expect(tracker.getIssue(1)).rejects.toThrow("ASH-1 has moved: it is OPS-7 now");
  });

  it("notices a refused sign-in, even where Jira answers as if to a visitor", async () => {
    const { jira, tracker } = setup();
    jira.next = () =>
      Response.json(
        { issues: [] },
        { headers: { "x-seraph-loginreason": "AUTHENTICATED_FAILED" } },
      );
    await expect(tracker.openIssues()).rejects.toThrow("refused Ash's sign-in");
    jira.next = () => new Response("", { status: 401 });
    await expect(tracker.openIssues()).rejects.toThrow("check JIRA_EMAIL");
  });

  it("changes labels in one request, and has the search look those tickets up afresh", async () => {
    const { jira, tracker } = setup();
    const { id } = jira.add("ASH-1", { labels: ["ash:go", "bug"] });
    await tracker.setLabels(1, { remove: ["ash:go"], add: ["ash:working"] });
    expect(jira.issues.get("ASH-1")?.fields.labels).toEqual(["bug", "ash:working"]);
    await tracker.setLabels(1, {});
    expect(jira.calls).toHaveLength(1);
    await tracker.issuesWithLabel("ash:go");
    const { query } = jira.calls[1] ?? fail("no search");
    expect(query.getAll("reconcileIssues")).toEqual([id]);
    expect(query.get("jql")).toBe(
      'project = "ASH" AND labels = "ash:go" AND statusCategory != Done ORDER BY created ASC',
    );
  });

  it("reads every page", async () => {
    const { jira, tracker } = setup();
    jira.pageSize = 2;
    for (let n = 1; n <= 5; n += 1) jira.add(`ASH-${String(n)}`);
    expect((await tracker.allIssues(new Date())).map((i) => i.number)).toEqual([1, 2, 3, 4, 5]);
    expect(jira.calls[0]?.query.get("jql")).toMatch(/AND updated >= "-[12]m"/);
    for (let n = 0; n < 5; n += 1) await tracker.addComment(1, `Comment ${String(n)}`);
    expect(await tracker.listComments(1)).toHaveLength(5);
  });

  it("posts a long comment in parts and reads it as one", async () => {
    const { jira, tracker } = setup();
    const issue = jira.add("ASH-1");
    const words = Array.from({ length: 9000 }, (_, i) => `word${String(i)}`).join(" ");
    const made = await tracker.addComment(1, `${MARKERS.plan}\n## Plan\n\n${words}\n\nThe end.`);
    expect(made.id).toBe("1");
    expect(issue.comments.length).toBeGreaterThan(1);
    const comments = await tracker.listComments(1);
    expect(comments).toHaveLength(1);
    const plan = latest(comments, MARKERS.plan)?.body ?? "";
    expect(plan.match(/word\d+/g)).toHaveLength(9000);
    expect(plan).not.toContain("ash:more");
    expect(plan.endsWith("The end.")).toBe(true);
  });

  it("finds a comment whose answer got lost, rather than post it twice", async () => {
    const { jira, tracker } = setup();
    const issue = jira.add("ASH-1");
    issue.comments.push({
      id: "7",
      author: person("me"),
      created: new Date().toISOString(),
      body: fromMarkdown("**Hello**"),
    });
    jira.next = () => new Response("", { status: 502 });
    expect((await tracker.addComment(1, "**Hello**")).id).toBe("7");
    expect(issue.comments).toHaveLength(1);
  }, 10_000);

  it("leaves a description alone when nothing in it changes", async () => {
    const { jira, tracker } = setup();
    jira.add("ASH-1", { description: fromMarkdown("# Epic\n\n- [ ] one") });
    await tracker.setBody(1, "# Epic\n\n- [ ] one\n");
    expect(jira.calls.filter((c) => c.method === "PUT")).toEqual([]);
    await refreshEpicTree(tracker, 1);
    const writes = () => jira.calls.filter((c) => c.method === "PUT").length;
    expect(writes()).toBe(1);
    await refreshEpicTree(tracker, 1);
    expect(writes()).toBe(1);
    expect((await tracker.getIssue(1)).body).toContain("<!-- ash:tree:start -->");
  });

  it("makes tickets, epics and links across projects", async () => {
    const { jira, tracker } = setup();
    const epic = await tracker.createIssue({ title: "E", body: "B", labels: ["ash:epic"] });
    const task = await tracker.createIssue({ title: "T", body: "B", labels: ["two words"] });
    jira.add("OPS-2");
    expect([epic.number, task.number]).toEqual([1, 2]);
    expect(jira.issues.get("ASH-1")?.fields.issuetype).toEqual({ id: "4" });
    expect(jira.issues.get("ASH-2")?.fields).toMatchObject({
      issuetype: { id: "3" },
      labels: ["two-words"],
    });
    expect(await tracker.addBlocker(2, { tracker: "jira:OPS", number: 2 })).toBe(true);
    expect(jira.calls.at(-1)?.body).toEqual({
      type: { name: "Blocks" },
      inwardIssue: { key: "OPS-2" },
      outwardIssue: { key: "ASH-2" },
    });
    expect(await tracker.addToEpic(1, { tracker: "jira:ASH", number: 2 })).toBe(true);
    expect((await tracker.parentIssue(2))?.number).toBe(1);
    expect(await tracker.parentIssue(1)).toBeUndefined();
    jira.next = () => Response.json({ id: "1", key: "ASH-1" });
    expect(await tracker.parentIssue(1)).toBeUndefined();
    jira.next = () =>
      Response.json({ errors: { parent: "Given parent is not appropriate" } }, { status: 400 });
    expect(await tracker.addToEpic(1, { tracker: "jira:OPS", number: 2 })).toBe(false);
    expect(await tracker.addBlocker(2, { tracker: "linear:OPS", number: 2 })).toBe(false);
  });

  it("writes blockers down where the site has no such link", async () => {
    const { jira, tracker } = setup();
    jira.linkTypes = [{ name: "Relates", inward: "relates to", outward: "relates to" }];
    expect(await tracker.addBlocker(2, { tracker: "jira:ASH", number: 1 })).toBe(false);
    expect(await tracker.linksNote()).toContain("no link type called Blocks");
  });

  it("reads blockers in any project, and not what the ticket itself blocks", async () => {
    const { jira, tracker } = setup();
    const [type] = jira.linkTypes;
    const relates = { name: "Relates", inward: "relates to", outward: "relates to" };
    jira.add("ASH-1", {
      issuelinks: [
        { type, inwardIssue: jira.add("ASH-2") },
        { type, inwardIssue: jira.add("OPS-3") },
        { type, outwardIssue: jira.add("ASH-4") },
        { type: relates, inwardIssue: jira.add("ASH-5") },
      ],
    });
    const found = await tracker.blockedBy(1);
    expect(found.map((i) => nameFrom(tracker, idOf(tracker, i)))).toEqual(["ASH-2", "OPS-3"]);
  });

  it("finds one person to assign, and says when there are none", async () => {
    const { jira, tracker } = setup();
    jira.add("ASH-1");
    expect(await tracker.assign(1, "me")).toBe("ME");
    expect(await tracker.assign(1, "ada")).toBe("ADA");
    expect(jira.calls.at(-1)?.body).toEqual({ accountId: "ada" });
    await expect(tracker.assign(1, "ad")).rejects.toThrow("Nobody with the name or email ad");
  });

  it("shares a project between repositories by label", async () => {
    const { jira, tracker } = setup({ project: "acme/web", all: ["acme/web", "acme/api"] });
    jira.add("ASH-1", { labels: ["acme/api"] });
    jira.add("ASH-2", { labels: ["acme/web"] });
    jira.add("ASH-3");
    const mine = await tracker.issuesWithLabel("ash:go");
    expect(mine.map((i) => i.number)).toEqual([2, 3]);
    expect(mine.map((i) => tracker.whyNotOurs(i))).toEqual([
      undefined,
      expect.stringContaining("label it with one of acme/web, acme/api"),
    ]);
  });
});

describe("who Ash listens to in Jira", () => {
  const said = (id: string, author: object | null) => ({
    id,
    author,
    created: `2026-12-0${id}T10:00:00.000+0000`,
    body: fromMarkdown(id),
  });

  it("hears only people who can edit the project's tickets, and itself", async () => {
    const { jira, tracker, lines } = setup();
    jira
      .add("ASH-1")
      .comments.push(
        said("1", person("dev")),
        said("2", person("me")),
        said("3", person("viewer")),
        said("4", person("robot", { accountType: "app" })),
        said("5", person("client", { accountType: "customer" })),
        said("6", person("dev", { active: false, displayName: "Gone" })),
        said("7", null),
      );
    expect((await tracker.listComments(1)).map((c) => c.id)).toEqual(["1", "2"]);
    expect(lines[0]).toContain("left out 5 comments");
    expect(lines[0]).toContain("VIEWER, ROBOT, CLIENT, Gone, someone not signed in");
  });

  it("stops, rather than guess, when it can't ask who may edit", async () => {
    const { jira, tracker } = setup();
    jira.missing = ["ADMINISTER_PROJECTS"];
    jira.add("ASH-1").comments.push(said("1", person("dev")));
    await expect(tracker.listComments(1)).rejects.toThrow("Administer projects");
    await expect(tracker.checkAccess()).rejects.toThrow("needs more permission in the project ASH");
    jira.missing = [];
    await expect(tracker.checkAccess()).resolves.toBeUndefined();
  });

  it("reads who released a ticket and who last wrote it", async () => {
    const { jira, tracker } = setup();
    const change = (day: number, by: string, field: string, from: string, to: string) => ({
      created: `2026-12-0${String(day)}T12:00:00.000+0200`,
      author: person(by),
      items: [{ field, fromString: from, toString: to }],
    });
    jira
      .add("ASH-1")
      .changes.push(
        change(5, "viewer", "description", "a", "b"),
        change(4, "dev", "labels", "bug", "bug ash:go"),
        change(6, "viewer", "labels", "bug ash:go", "ash:go"),
        change(3, "viewer", "labels", "", "ash:go-slow"),
      );
    expect(await tracker.history(1)).toEqual({
      released: [{ at: "2026-12-04T10:00:00.000Z", by: "DEV", canWrite: true }],
      written: [
        { at: "2026-12-01T09:00:00.000Z", by: "DEV", canWrite: true },
        { at: "2026-12-05T10:00:00.000Z", by: "VIEWER", canWrite: false },
      ],
    });
    jira.add("ASH-2", { creator: person("viewer") });
    expect((await tracker.history(2)).released[0]?.canWrite).toBe(false);
  });
});

describe("signing in to Jira", () => {
  const exec = () => Promise.reject(new Error("not used"));
  const project = parseProject("acme/web@jira:ASH");
  const env = {
    GITHUB_TOKEN: "t",
    JIRA_URL: "acme.atlassian.net",
    JIRA_EMAIL: "a@example.com",
    JIRA_API_TOKEN: "k",
  };

  it("pairs a Jira project with a forge, and opens others when needed", async () => {
    const { tracker, forge, elsewhere } = (await connect([project], exec, env)).projects[0] ?? {};
    expect([tracker?.name, forge?.path]).toEqual(["jira:ASH", "acme/web"]);
    expect(elsewhere?.jiraUrl).toBe("https://acme.atlassian.net");
    expect(await elsewhere?.open("jira:ash")).toBe(tracker);
    expect((await elsewhere?.open("jira:OPS"))?.name).toBe("jira:OPS");
  });

  it("says what is missing", async () => {
    await expect(connect([project], exec, { ...env, JIRA_EMAIL: "" })).rejects.toThrow(
      /No Jira sign-in: set JIRA_URL/,
    );
  });
});
