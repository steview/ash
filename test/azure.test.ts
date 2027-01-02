import { describe, expect, it } from "vitest";
import { allows } from "../src/azure/access.js";
import { azureRepositoryAt } from "../src/azure/address.js";
import { AzureBoards } from "../src/azure/boards.js";
import { AzureDevOps } from "../src/azure/client.js";
import { AzureRepos } from "../src/azure/host.js";
import {
  DESCRIPTION_LIMIT,
  fromHtml,
  fromWorkItem,
  joinDescription,
  MORE,
  splitDescription,
  toWorkItem,
} from "../src/azure/markdown.js";
import { AzureRepoMaker } from "../src/azure/repos.js";
import { connect, connectOne } from "../src/hosts/connect.js";
import { readLinks, refFrom } from "../src/hosts/links.js";
import { parseProject, parseTicket, projectName } from "../src/hosts/resolve.js";
import type { Sharing } from "../src/hosts/sharing.js";
import { whyNotReleased } from "../src/hosts/trust.js";
import { ticketMarker, type PullRequest, type Tracker } from "../src/hosts/types.js";
import { parseCatalog, repoUrl } from "../src/planning/catalog.js";
import { foldersFor } from "../src/planning/repos.js";
import { parseOwner } from "../src/planning/suite.js";
import { branchFor, DEFAULT_BRANCH, findTemplate } from "../src/project/conventions.js";
import { looksSecret, missingSecrets } from "../src/project/secrets.js";
import { projectFromRemote } from "../src/project/wizard.js";
import { ConfigSchema } from "../src/project/config.js";
import { MARKERS } from "../src/run/phase.js";
import type { Exec } from "../src/util/exec.js";

const ITEMS = "/_apis/wit/workitems";
const REPO = "/shop/_apis/git/repositories/web";
const PULLS = `${REPO}/pullrequests`;
const SHA = { head: "a".repeat(40), base: "b".repeat(40), pushed: "c".repeat(40) };
const GIT = "2e9eb7ed-3c0a-47d4-87c1-0ffdd275fd87";
const CSS = "83e28ad4-2d72-4ceb-97b0-c7726d5502c3";
const PERSON = "Microsoft.IdentityModel.Claims.ClaimsIdentity;";

interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
  headers: Record<string, string>;
}
type Answer = object | number | string | ((call: Call) => object | number);

const person = (id: string) => ({ id, displayName: id.toUpperCase(), uniqueName: `${id}@a.test` });
const list = (...value: unknown[]) => ({ count: value.length, value });

/** Who can write, in both kinds of permission: dev through a group, ash itself. Not reader, nor the bot. */
const PEOPLE: Record<string, Answer> = {
  "GET /_apis/connectionData": {
    authenticatedUser: {
      id: "ash",
      providerDisplayName: "ASH",
      properties: { Account: { $value: "ash@a.test" } },
    },
  },
  "GET /_apis/identities": ({ query }) => {
    const id = query.get("identityIds") ?? "";
    const service = id === "bot";
    return list({
      descriptor: `${service ? "Microsoft.TeamFoundation.ServiceIdentity;" : PERSON}${id}`,
      isActive: id !== "left",
      memberOf: id === "reader" ? ["readers"] : ["writers"],
    });
  },
  [`GET /_apis/securitynamespaces/${GIT}`]: list({
    actions: [
      { bit: 4, name: "GenericContribute" },
      { bit: 256, name: "CreateRepository" },
    ],
  }),
  [`GET /_apis/securitynamespaces/${CSS}`]: list({
    actions: [{ bit: 32, name: "WORK_ITEM_WRITE" }],
  }),
  [`GET /_apis/accesscontrollists/${GIT}`]: ({ query }) =>
    query.get("token") === "repoV2/p1"
      ? list({ token: "repoV2/p1", acesDictionary: { writers: { allow: 4, deny: 0 } } })
      : list(),
  [`GET /_apis/accesscontrollists/${CSS}`]: ({ query }) =>
    list({ token: query.get("token"), acesDictionary: { writers: { allow: 32, deny: 0 } } }),
  [`GET /_apis/permissions/${GIT}/4`]: list(true),
  [`GET /_apis/permissions/${CSS}/32`]: list(true),
  [`GET ${REPO}`]: { id: "r1", project: { id: "p1" } },
  "GET /shop/_apis/wit/classificationnodes/areas": { identifier: "area" },
  "GET /shop/_apis/wit/workitemtypes": list(
    {
      name: "Issue",
      states: [
        { name: "To Do", category: "Proposed" },
        { name: "Doing", category: "InProgress" },
        { name: "Done", category: "Completed" },
      ],
    },
    {
      name: "Task",
      states: [
        { name: "To Do", category: "Proposed" },
        { name: "Done", category: "InProgress" },
        { name: "Removed", category: "Removed" },
      ],
    },
  ),
};

/** Answers by `METHOD /path` after the organisation, where a number is a status with an error. */
function azure(answers: Record<string, Answer>) {
  const calls: Call[] = [];
  const all: Record<string, Answer> = { ...PEOPLE, ...answers };
  const f = ((url: string, init: RequestInit) => {
    const at = new URL(url);
    const sent = init.body as string | undefined;
    const call: Call = {
      method: init.method ?? "GET",
      path: decodeURIComponent(at.pathname).replace("/acme", ""),
      query: at.searchParams,
      body: sent ? (JSON.parse(sent) as unknown) : undefined,
      headers: init.headers as Record<string, string>,
    };
    calls.push(call);
    const found = all[`${call.method} ${call.path}`] ?? 404;
    if (typeof found === "string") return Promise.resolve(new Response(found));
    const answer =
      typeof found === "function" ? (found as (c: Call) => object | number)(call) : found;
    return Promise.resolve(
      typeof answer === "number"
        ? new Response(answer === 302 ? null : JSON.stringify({ message: "no" }), {
            status: answer,
          })
        : new Response(JSON.stringify(answer)),
    );
  }) as unknown as typeof fetch;
  const lines: string[] = [];
  const log = (l: string) => lines.push(l);
  const api = new AzureDevOps("acme", "secret", f);
  return {
    api,
    calls,
    lines,
    boards: (codeHere = true, sharing?: Sharing) =>
      new AzureBoards(api, "acme/shop", { codeHere, log, sharing }),
    repos: new AzureRepos(api, "acme/shop/web", { ticketsHere: true, log }),
    sent: (method: string) => calls.filter((c) => c.method === method),
  };
}

const item = (id: number, fields: object = {}, over: object = {}) => ({
  id,
  rev: 3,
  fields: {
    "System.TeamProject": "shop",
    "System.WorkItemType": "Issue",
    "System.Title": "Thing",
    "System.State": "To Do",
    ...fields,
  },
  ...over,
});
const link = (rel: string, to: number) => ({
  rel: `System.LinkTypes.${rel}`,
  url: `https://dev.azure.com/acme/_apis/wit/workItems/${String(to)}`,
});

describe("Azure DevOps addresses", () => {
  it("names projects, repositories and tickets", () => {
    const spec = parseProject("azure:acme/Shop front");
    expect(spec).toEqual({ forge: "azure", path: "acme/Shop%20front/Shop%20front" });
    expect(parseProject(projectName(spec))).toEqual(spec);
    expect(parseTicket("azure:acme/shop/web#12")).toEqual({
      project: { forge: "azure", path: "acme/shop/web" },
      number: 12,
    });
    const split = parseTicket("o/r@azure:acme/shop#12");
    expect(split.project.tickets).toEqual({ kind: "azure", key: "acme/shop" });
    expect(projectName(split.project)).toBe("o/r@azure:acme/shop");
    for (const bad of ["azure:acme", "azure:a/b/c/d", "o/r@azure:acme", "azure:a/b?x"])
      expect(() => parseProject(bad)).toThrow(/azure:organisation\/project/);
    expect(() => parseTicket("azure:acme/shop-2")).toThrow(/expected/);
    expect(foldersFor([spec])).toEqual(["Shop-front"]);
  });

  it("knows a repository by each of its addresses", () => {
    for (const url of [
      "https://dev.azure.com/acme/shop/_git/web",
      "https://someone@dev.azure.com/acme/shop/_git/web?path=/a",
      "git@ssh.dev.azure.com:v3/acme/shop/web",
      "https://acme.visualstudio.com/DefaultCollection/shop/_git/web",
      "acme@vs-ssh.visualstudio.com:v3/acme/shop/web",
    ])
      expect(projectFromRemote(url)).toEqual({ forge: "azure", path: "acme/shop/web" });
    expect(azureRepositoryAt("https://dev.azure.com/acme/_git/shop")).toBe("acme/shop/shop");
    expect(azureRepositoryAt("https://dev.azure.com.evil.test/acme/shop/_git/web")).toBeUndefined();
    expect(azureRepositoryAt("https://dev.azure.com/acme/shop/_wiki")).toBeUndefined();
  });

  it("reads and writes the links in a description", () => {
    const home = azure({}).boards();
    const body = [
      "## Blocked by",
      "- #4",
      "- AB#5",
      "- azure:acme/other/web#6",
      "- https://dev.azure.com/acme/Shop%20front/_workitems/edit/7/",
      "- https://acme.visualstudio.com/DefaultCollection/shop/_workitems/edit/8",
      "- o/r#9",
    ].join("\n");
    expect(readLinks(body, home).blockedBy).toEqual([
      { tracker: "azure:acme/shop", number: 4 },
      { tracker: "azure:acme/shop", number: 5 },
      { tracker: "azure:acme/other", number: 6 },
      { tracker: "azure:acme/Shop%20front", number: 7 },
      { tracker: "azure:acme/shop", number: 8 },
      { tracker: "o/r", number: 9 },
    ]);
    expect(refFrom(home, { tracker: "azure:acme/shop", number: 4 }, "u")).toBe("#4");
    expect(refFrom(home, { tracker: "azure:acme/other", number: 4 }, "u")).toBe("u");
    const github = { kind: "github", name: "o/r" } as Tracker;
    expect(refFrom(github, { tracker: "azure:acme/shop", number: 4 }, "u")).toBe("u");
  });

  it("has a place in catalogs, and for templates and new repositories", () => {
    const text = `apiVersion: backstage.io/v1alpha1
kind: Component
metadata:
  name: web
  annotations:
    backstage.io/source-location: url:https://dev.azure.com/acme/shop/_git/web/
    ash-tickets: azure:acme/plans
spec: { type: website, lifecycle: production, owner: acme }
`;
    const project = parseCatalog(text, {}).repos[0]?.project;
    expect(project).toEqual(parseProject("azure:acme/shop/web@azure:acme/plans"));
    expect(project && repoUrl(project, {})).toBe("https://dev.azure.com/acme/shop/_git/web/");
    expect(parseOwner("azure:acme/shop")).toEqual({ forge: "azure", owner: "acme/shop" });
    expect(() => parseOwner("azure:acme")).toThrow(/azure:organisation\/project/);
    const place = ".azuredevops/pull_request_template.md";
    expect(findTemplate("azure", ["docs/pull_request_template.md", place])).toBe(place);
    const names = { ticket: "AB#12", key: "ab-12", title: "Add it", labels: [] };
    expect(branchFor({ branch: DEFAULT_BRANCH, title: "", types: {} }, names)).toBe(
      "ash/ab-12-add-it",
    );
    expect(branchFor({ branch: "{ticket}", title: "", types: {} }, names)).toBe("AB12");
  });
});

describe("text in Azure DevOps", () => {
  it("writes Markdown that reads back the same", () => {
    const text = `${MARKERS.plan}\n> a < b && c &lt; d\n\n<details><summary>x</summary>\n</details>`;
    const sent = toWorkItem(text);
    expect(sent).not.toMatch(/[<>]/);
    // Whether or not Azure DevOps decodes it as it saves.
    expect(fromWorkItem(sent, "markdown")).toBe(text);
    expect(fromWorkItem(text, "Markdown")).toBe(text);
  });

  it("reads what its editor writes as Markdown, without what it hides", () => {
    expect(
      fromHtml(
        '<div>Do <b>this</b>:<br></div><ul><li>one<ul><li>two</li></ul></li><li>see <a href="https://a.test/?a=1&amp;b=2">it</a></li></ul><!-- hidden --><h2>Then</h2><pre><code>a &lt; b\n  c</code></pre><div>x&nbsp;y</div>',
      ),
    ).toBe(
      "Do **this**:\n\n- one\n   - two\n- see [it](https://a.test/?a=1&b=2)\n\n## Then\n\n```\na < b\n  c\n```\n\nx y",
    );
    expect(
      fromHtml("<table><tr><th>a</th><th>b</th></tr><tr><td>1</td><td>2</td></tr></table>"),
    ).toBe("| a | b |\n| --- | --- |\n| 1 | 2 |");
    expect(fromHtml("<script>x</script><a href='javascript:x'>y</a>")).toBe("y");
  });

  it("splits a long description so that it reads back whole", () => {
    const code = `\`\`\`\n${"code\n\n".repeat(300)}\`\`\``;
    const body = `${"Words.\n\n".repeat(400)}${code}\n\nEnd ${"x".repeat(50)}`;
    const { description, rest } = splitDescription(body);
    expect(description.length).toBeLessThanOrEqual(DESCRIPTION_LIMIT);
    expect(rest).toContain(code);
    expect(joinDescription(description, `${MORE}\n${rest ?? ""}`)).toBe(body);
    expect(joinDescription(description, undefined)).toBe(body.slice(0, -(rest?.length ?? 0)));
    for (const odd of ["y".repeat(9000), "line\n".repeat(2000)]) {
      const s = splitDescription(odd);
      expect(s.description.length).toBeLessThanOrEqual(DESCRIPTION_LIMIT);
      expect(joinDescription(s.description, `${MORE}\n${s.rest ?? ""}`)).toBe(odd);
    }
    expect(splitDescription("short")).toEqual({ description: "short" });
  });
});

describe("who can write in Azure DevOps", () => {
  const at = (token: string, aces: object, inheritPermissions = true) => ({
    token,
    inheritPermissions,
    acesDictionary: aces as Record<string, { allow: number; deny: number }>,
  });
  const yes = { allow: 4, deny: 0 };
  const no = { allow: 0, deny: 4 };

  it("works it out as Azure DevOps does", () => {
    const can = (...lists: ReturnType<typeof at>[]) =>
      allows(lists, ["repo", "project"], ["me", "team"], 4);
    expect(can()).toBe(false);
    expect(can(at("project", { team: yes }))).toBe(true);
    expect(can(at("project", { team: { allow: 2, deny: 0 } }))).toBe(false);
    expect(can(at("project", { others: yes }))).toBe(false);
    // The nearest counts, for each person or group.
    expect(can(at("repo", { team: no }), at("project", { team: yes }))).toBe(false);
    expect(can(at("repo", { team: yes }), at("project", { team: no }))).toBe(true);
    // A no wins from a yes that someone has another way.
    expect(can(at("project", { me: yes, team: no }))).toBe(false);
    expect(can(at("repo", {}, false), at("project", { team: yes }))).toBe(false);
  });

  it("listens to people who can push, and to itself", async () => {
    const say = (id: number, who: string | null, over: object = {}) => ({
      id,
      content: `from ${who ?? "nobody"}`,
      publishedDate: `2027-01-02T10:0${String(id)}:00Z`,
      commentType: "text",
      author: who ? person(who) : null,
      ...over,
    });
    const { repos, lines } = azure({
      [`GET ${PULLS}/4/threads`]: list(
        { id: 1, comments: [say(1, "dev"), say(2, "reader"), say(3, "ash")] },
        { id: 2, comments: [say(4, "bot"), say(5, "left"), say(6, null)] },
        { id: 3, comments: [say(7, "dev", { commentType: "system" })] },
        { id: 4, isDeleted: true, comments: [say(7, "dev")] },
        { id: 5, comments: [say(7, "dev", { isDeleted: true })] },
        { id: 6, comments: [say(7, "ash", { content: `${MORE}\nrest` })] },
        {
          id: 7,
          comments: [say(8, "dev")],
          threadContext: { filePath: "/src/a.ts", rightFileStart: { line: 9 } },
        },
      ),
    });
    const said = await repos.conversation(4);
    expect(said.comments.map((c) => [c.id, c.body])).toEqual([
      ["1.1", "from dev"],
      ["1.3", "from ash"],
    ]);
    expect(said.lineComments).toMatchObject([
      { id: "7.8", path: "src/a.ts", line: 9, user: { login: "DEV" } },
    ]);
    expect(lines).toEqual([
      "azure:acme/shop/web!4: left out 4 comments from people who can't write to the project: READER, BOT, LEFT, a deleted account",
    ]);
  });

  it("stops if it isn't allowed to know who can write", async () => {
    const closed = azure({ [`GET /_apis/accesscontrollists/${GIT}`]: 403 });
    await expect(closed.repos.checkAccess()).rejects.toThrow(/won't say who can write/);
    const noIdentity = azure({ "GET /_apis/identities": 401 });
    await expect(noIdentity.repos.checkAccess()).rejects.toThrow(/Identity \(Read\)/);
    const readOnly = azure({ [`GET /_apis/permissions/${CSS}/32`]: list(false) });
    await expect(readOnly.boards().checkAccess()).rejects.toThrow(/Edit work items in this node/);
    await azure({}).repos.checkAccess();
    await azure({}).boards().checkAccess();
  });

  it("says when its token is refused, even where a visitor gets an answer", async () => {
    const signIn = azure({ [`GET ${REPO}`]: 302 });
    await expect(signIn.repos.checkAccess()).rejects.toThrow(/AZURE_DEVOPS_TOKEN/);
    const visitor = azure({
      "GET /_apis/connectionData": {
        authenticatedUser: { id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" },
      },
    });
    await expect(visitor.api.me()).rejects.toThrow(/AZURE_DEVOPS_TOKEN/);
  });
});

describe("Azure Boards", () => {
  it("reads a work item with everything people wrote in it", async () => {
    const { boards, calls } = azure({
      [`GET ${ITEMS}/12`]: item(
        12,
        {
          "System.Description": "Do &lt;this&gt;",
          "Microsoft.VSTS.Common.AcceptanceCriteria": "<div>It works</div>",
          "System.Tags": "ash:go; Web",
          "System.AssignedTo": person("dev"),
        },
        { multilineFieldsFormat: { "System.Description": "markdown" } },
      ),
      [`GET ${ITEMS}/13`]: item(13, { "System.TeamProject": "secret" }),
      [`GET ${ITEMS}/14`]: item(14, { "System.State": "Done", "System.Reason": "Duplicate" }),
      [`GET ${ITEMS}/15`]: item(15, { "System.WorkItemType": "Task", "System.State": "Done" }),
      [`GET ${ITEMS}/16`]: item(16, { "System.WorkItemType": "Task", "System.State": "Removed" }),
    });
    const tracker = boards();
    expect(await tracker.getIssue(12)).toEqual({
      number: 12,
      title: "Thing",
      body: "Do <this>\n\n## Acceptance criteria\n\nIt works",
      state: "open",
      html_url: "https://dev.azure.com/acme/shop/_workitems/edit/12",
      labels: [{ name: "ash:go" }, { name: "Web" }],
      state_reason: null,
      assignees: [{ login: "DEV" }],
    });
    expect(calls[0]?.headers.authorization).toBe(
      `Basic ${Buffer.from(":secret").toString("base64")}`,
    );
    await expect(tracker.getIssue(13)).rejects.toThrow(/in the project secret, not shop/);
    expect(await tracker.getIssue(14)).toMatchObject({
      state: "closed",
      state_reason: "duplicate",
    });
    // "Done" isn't the end for this type.
    expect((await tracker.getIssue(15)).state).toBe("open");
    expect(await tracker.getIssue(16)).toMatchObject({ state_reason: "not_planned" });
  });

  it("names tickets so that they link from wherever the code is", () => {
    const here = azure({}).boards();
    expect([here.ticketName(12), here.branchKey(12), here.closingLine(12)]).toEqual([
      "#12",
      "12",
      "Closes #12",
    ]);
    const github = azure({}).boards(false);
    expect([github.ticketName(12), github.branchKey(12), github.closingLine(12)]).toEqual([
      "AB#12",
      "ab-12",
      "Fixes AB#12",
    ]);
  });

  it("finds tickets by tag, and leaves out tags that only look like it", async () => {
    const { boards, sent } = azure({
      "POST /shop/_apis/wit/wiql": { workItems: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }] },
      [`GET ${ITEMS}`]: list(
        item(1, { "System.Tags": "Ash:Go" }),
        item(2, { "System.Tags": "ash:gone" }),
        null,
        item(4, { "System.Tags": "ash:go", "System.State": "Done" }),
      ),
    });
    const tracker = boards();
    expect((await tracker.issuesWithLabel("ash:go")).map((i) => i.number)).toEqual([1]);
    expect((await tracker.issuesWithLabel("ash:go", "closed")).map((i) => i.number)).toEqual([4]);
    await tracker.issuesWithLabel("it's");
    await tracker.openIssues();
    await tracker.allIssues(new Date("2027-01-02T00:00:00Z"));
    const queries = sent("POST").map((c) => (c.body as { query: string }).query);
    expect(queries[2]).toContain("CONTAINS 'it''s'");
    // Only the states that are an end for every type.
    expect(queries[3]).toContain("NOT IN ('Removed')");
    expect(queries[4]).toContain("[System.ChangedDate] >= '2027-01-02T00:00:00.000Z'");
  });

  it("keeps to its own tickets where several repositories share a project", async () => {
    const all = ["acme/shop/web", "acme/shop/api"];
    const { boards } = azure({
      "POST /shop/_apis/wit/wiql": { workItems: [{ id: 1 }, { id: 2 }] },
      [`GET ${ITEMS}`]: list(
        item(1, { "System.Tags": "ash:go; acme/shop/api" }),
        item(2, { "System.Tags": "ash:go" }),
      ),
    });
    const api = boards(true, { project: "acme/shop/api", all });
    const [mine] = await api.issuesWithLabel("ash:go");
    expect(mine?.number).toBe(1);
    const [first] = await boards(true, { project: "acme/shop/web", all }).issuesWithLabel("ash:go");
    expect(first && api.whyNotOurs(first)).toMatch(/label it with one of acme\/shop\/web/);
  });

  it("changes tags without losing one that someone adds meanwhile", async () => {
    let tags = "Web; ash:go";
    let rev = 3;
    const { boards, sent } = azure({
      [`GET ${ITEMS}/12`]: () => item(12, { "System.Tags": tags }, { rev }),
      [`PATCH ${ITEMS}/12`]: () => {
        if (rev === 3) {
          rev = 4;
          tags += "; urgent";
          return 412;
        }
        return item(12);
      },
    });
    await boards().setLabels(12, { add: ["ash:running", "web"], remove: ["ASH:go", "none"] });
    expect(sent("PATCH").at(-1)?.body).toEqual([
      { op: "test", path: "/rev", value: 4 },
      { op: "replace", path: "/fields/System.Tags", value: "Web; urgent; ash:running" },
    ]);
    expect(sent("PATCH").at(-1)?.headers["content-type"]).toBe("application/json-patch+json");
    await boards().setLabels(12, { remove: ["none"] });
    expect(sent("PATCH")).toHaveLength(2);
  });

  it("knows who released a ticket and who wrote it", async () => {
    const changed = (by: string | undefined, at: string, fields: object) => ({
      revisedBy: person("reader"),
      revisedDate: "9999-01-01T00:00:00Z",
      fields: {
        ...(by ? { "System.ChangedBy": { newValue: person(by) } } : {}),
        "System.ChangedDate": { newValue: at },
        ...fields,
      },
    });
    const updates = [
      changed("reader", "2027-01-01T10:00:00Z", {
        "System.Title": { newValue: "T" },
        "System.Description": { newValue: "D" },
      }),
      changed("dev", "2027-01-01T11:00:00Z", { "System.Tags": { newValue: "web; ash:go" } }),
      // By the same person as before, so it doesn't say who.
      changed(undefined, "2027-01-01T12:00:00Z", {
        "System.Tags": { oldValue: "web; ash:go", newValue: "ash:go" },
      }),
    ];
    const answers = { "GET /shop/_apis/wit/workItems/12/updates": () => list(...updates) };
    const tracker = azure(answers).boards();
    const history = await tracker.history(12);
    expect(history.released).toEqual([{ at: "2027-01-01T11:00:00Z", by: "DEV", canWrite: true }]);
    expect(history.written).toEqual([
      { at: "2027-01-01T10:00:00Z", by: "READER", canWrite: false },
      { at: "2027-01-01T10:00:00Z", by: "READER", canWrite: false },
    ]);
    expect(whyNotReleased(history, true)).toBeUndefined();
    updates.push(
      changed("reader", "2027-01-01T13:00:00Z", {
        "Microsoft.VSTS.Common.AcceptanceCriteria": { newValue: "Do something else" },
      }),
    );
    expect(whyNotReleased(await tracker.history(12), true)).toMatch(/READER.*wrote or changed it/);
  });

  it("moves a ticket, assigns it and rewrites only its description", async () => {
    const criteria = { "Microsoft.VSTS.Common.AcceptanceCriteria": "<p>It costs $& more</p>" };
    const { boards, sent } = azure({
      [`GET ${ITEMS}/12`]: item(12, { "System.Description": "<p>Old</p>", ...criteria }),
      [`PATCH ${ITEMS}/12`]: item(12, { "System.AssignedTo": person("ash") }),
    });
    const tracker = boards();
    const status = await tracker.status(12);
    expect(status.now).toEqual({ id: "To Do", name: "To Do", stage: "before" });
    expect(status.choices.map((s) => s.stage)).toEqual(["before", "started", "closed"]);
    await status.move({ id: "Doing", name: "Doing", stage: "started" });
    expect(await tracker.assign(12, "me")).toBe("ASH");
    const { body } = await tracker.getIssue(12);
    await tracker.setBody(12, body ?? "");
    await tracker.setBody(12, `${body ?? ""}\n\n<!-- x -->`);
    expect(sent("PATCH").map((c) => c.body)).toEqual([
      [{ op: "add", path: "/fields/System.State", value: "Doing" }],
      [{ op: "add", path: "/fields/System.AssignedTo", value: "ash@a.test" }],
      [
        { op: "add", path: "/fields/System.Description", value: "Old\n\n&lt;!-- x --&gt;" },
        { op: "add", path: "/multilineFieldsFormat/System.Description", value: "Markdown" },
      ],
    ]);
  });

  it("creates epics and tickets as the types the project plans with", async () => {
    const types = "/shop/_apis/wit/workitemtypecategories/Microsoft";
    const { boards, sent } = azure({
      [`GET ${types}.EpicCategory`]: { defaultWorkItemType: { name: "Epic" } },
      [`GET ${types}.RequirementCategory`]: {
        defaultWorkItemType: { name: "Product Backlog Item" },
      },
      "POST /shop/_apis/wit/workitems/$Epic": item(1),
      "POST /shop/_apis/wit/workitems/$Product Backlog Item": item(2),
    });
    await boards().createIssue({ title: "E", body: "b", labels: ["ash:epic"] });
    await boards().createIssue({ title: "T", body: "b", labels: ["a;b", "c"] });
    expect(sent("POST").at(-1)?.body).toContainEqual({
      op: "add",
      path: "/fields/System.Tags",
      value: "a-b; c",
    });
  });

  it("reads and makes links across the organisation's projects, and no further", async () => {
    const other = { "System.TeamProject": "Shop front", "System.State": "Doing" };
    const relations = [
      link("Dependency-Reverse", 2),
      link("Dependency-Reverse", 3),
      link("Dependency-Forward", 9),
      link("Hierarchy-Reverse", 4),
      link("Hierarchy-Forward", 2),
      { rel: "ArtifactLink", url: "vstfs:///Git/PullRequestId/x" },
    ];
    const { boards, sent } = azure({
      [`GET ${ITEMS}/1`]: item(1, {}, { relations }),
      [`GET ${ITEMS}/4`]: item(4, other),
      [`GET ${ITEMS}/5`]: item(5),
      [`GET ${ITEMS}`]: list(item(2, { ...other, "System.WorkItemType": "Bug" }), null),
      "GET /Shop front/_apis/wit/workitemtypes": list(),
      [`PATCH ${ITEMS}/1`]: item(1),
      [`PATCH ${ITEMS}/5`]: item(5),
    });
    const tracker = boards();
    const blockers = await tracker.blockedBy(1);
    expect(blockers).toMatchObject([
      { number: 2, tracker: "azure:acme/Shop%20front", state: "open" },
      { number: 3, state: "open", title: "(Ash can't see it)" },
    ]);
    expect(await tracker.parentIssue(1)).toMatchObject({ number: 4 });
    expect((await tracker.subIssues(1)).map((i) => i.number)).toEqual([2]);
    expect(await tracker.parentIssue(5)).toBeUndefined();

    expect(await tracker.addBlocker(1, { tracker: "azure:ACME/other", number: 7 })).toBe(true);
    expect(await tracker.addBlocker(1, { tracker: "azure:acme/shop", number: 3 })).toBe(true);
    expect(await tracker.addBlocker(1, { tracker: "azure:beta/shop", number: 7 })).toBe(false);
    expect(await tracker.addBlocker(1, { tracker: "o/r", number: 7 })).toBe(false);
    expect(await tracker.addToEpic(4, { tracker: "azure:acme/shop", number: 5 })).toBe(true);
    // It is in another epic already, so the link has to be written.
    expect(await tracker.addToEpic(8, { tracker: "azure:acme/shop", number: 1 })).toBe(false);
    expect(sent("PATCH").map((c) => [c.path, c.body])).toEqual([
      [`${ITEMS}/1`, [{ op: "add", path: "/relations/-", value: link("Dependency-Reverse", 7) }]],
      [`${ITEMS}/5`, [{ op: "add", path: "/relations/-", value: link("Hierarchy-Reverse", 4) }]],
    ]);
  });

  it("writes comments in Markdown, and leaves out those of people who can't write", async () => {
    const path = "/shop/_apis/wit/workItems/12/comments";
    const say = (id: number, who: string, over: object = {}) => ({
      id,
      text: "<p>Hello</p>",
      format: "html",
      createdBy: person(who),
      createdDate: `2027-01-02T10:0${String(id)}:00Z`,
      ...over,
    });
    const { boards, calls, sent, lines } = azure({
      [`GET ${path}`]: ({ query }) =>
        query.get("continuationToken")
          ? { comments: [say(3, "ash", { text: "&lt;!-- x --&gt;", format: "markdown" })] }
          : { comments: [say(1, "dev"), say(2, "reader")], continuationToken: "a b" },
      [`POST ${path}`]: say(4, "ash"),
    });
    const tracker = boards();
    expect((await tracker.listComments(12)).map((c) => c.body)).toEqual(["Hello", "<!-- x -->"]);
    expect(calls.filter((c) => c.path === path)).toHaveLength(2);
    expect(lines[0]).toMatch(/^azure:acme\/shop#12: left out 1 comment .*: READER$/);
    await tracker.addComment(12, "<!-- ash:plan -->");
    expect(sent("POST")[0]?.body).toEqual({ text: "&lt;!-- ash:plan --&gt;" });
    expect(sent("POST")[0]?.query.get("format")).toBe("0");
  });
});

describe("Azure Repos", () => {
  const pull = (over: object = {}) => ({
    pullRequestId: 4,
    title: "(#12) Thing",
    description: `${ticketMarker(12)}\nbody`,
    status: "active",
    isDraft: true,
    creationDate: "2027-01-02T10:00:00Z",
    sourceRefName: "refs/heads/ash/12-thing",
    targetRefName: "refs/heads/main",
    mergeStatus: "succeeded",
    lastMergeSourceCommit: { commitId: SHA.head },
    lastMergeTargetCommit: { commitId: SHA.base },
    ...over,
  });
  const refs = list(
    { name: "refs/heads/ash/12-thing-2", objectId: "d".repeat(40) },
    { name: "refs/heads/ash/12-thing", objectId: SHA.pushed },
  );

  it("reads pull requests, without those from forks", async () => {
    const closed = (id: number, status: string, at: string) =>
      pull({ pullRequestId: id, status, closedDate: at });
    const { repos } = azure({
      [`GET ${PULLS}`]: ({ query }) => {
        const status = query.get("searchCriteria.status");
        if (status === "active") return list(pull(), pull({ pullRequestId: 5, forkSource: {} }));
        return status === "completed"
          ? list(closed(1, "completed", "2027-01-01T10:00:00Z"))
          : list(closed(2, "abandoned", "2027-01-01T11:00:00Z"));
      },
      [`GET ${PULLS}/4`]: pull(),
      [`GET ${REPO}/refs`]: refs,
    });
    expect(await repos.openPulls()).toMatchObject([
      {
        number: 4,
        html_url: "https://dev.azure.com/acme/shop/_git/web/pullrequest/4",
        draft: true,
        head: { ref: "ash/12-thing", sha: SHA.head },
        base: { ref: "main", sha: SHA.base },
        mergeable: true,
        closed_at: null,
      },
    ]);
    expect(await repos.closedPulls()).toMatchObject([
      { number: 2, merged_at: null, closed_at: "2027-01-01T11:00:00Z" },
      { number: 1, merged_at: "2027-01-01T10:00:00Z" },
    ]);
    // The branch itself says what was pushed last.
    expect((await repos.getPull(4)).head.sha).toBe(SHA.pushed);
  });

  it("knows conflicts from what isn't known yet", async () => {
    for (const [mergeStatus, mergeable] of [
      ["conflicts", false],
      ["rejectedByPolicy", true],
      ["queued", null],
      ["failure", null],
    ]) {
      const { repos } = azure({
        [`GET ${PULLS}/4`]: pull({ mergeStatus }),
        [`GET ${REPO}/refs`]: refs,
      });
      expect((await repos.getPull(4)).mergeable).toBe(mergeable);
    }
  });

  it("opens one that links to its ticket", async () => {
    const { repos, sent } = azure({
      [`POST ${PULLS}`]: pull(),
      [`POST ${PULLS}/4/labels`]: {},
    });
    const body = `${ticketMarker(12)}\nCloses #12`;
    await repos.createPull({ title: "T", head: "ash/12-thing", base: "main", draft: true, body });
    await repos.labelPull(4, ["ash:unverified"]);
    expect(sent("POST").map((c) => c.body)).toEqual([
      {
        title: "T",
        description: body,
        sourceRefName: "refs/heads/ash/12-thing",
        targetRefName: "refs/heads/main",
        isDraft: true,
        completionOptions: { deleteSourceBranch: true, transitionWorkItems: true },
        workItemRefs: [{ id: "12" }],
      },
      { name: "ash:unverified" },
    ]);
  });

  it("keeps a long description whole, in a comment of its own", async () => {
    let description = "";
    const comments: { id: number; content: string; author: object; publishedDate: string }[] = [];
    const publishedDate = "2027-01-02T10:00:00Z";
    const { repos, sent } = azure({
      [`POST ${PULLS}`]: ({ body }) => {
        ({ description } = body as { description: string });
        return pull({ description });
      },
      [`GET ${PULLS}/4`]: () => pull({ description }),
      [`GET ${REPO}/refs`]: refs,
      [`PATCH ${PULLS}/4`]: ({ body }) => {
        ({ description } = body as { description: string });
        return pull();
      },
      [`GET ${PULLS}/4/threads`]: () => list({ id: 9, comments }),
      [`POST ${PULLS}/4/threads`]: ({ body }) => {
        const [c] = (body as { comments: { content: string }[] }).comments;
        comments.push({ id: 2, content: c?.content ?? "", author: person("ash"), publishedDate });
        return { id: 9, comments };
      },
      [`PATCH ${PULLS}/4/threads/9/comments/2`]: ({ body }) =>
        Object.assign(comments[1] ?? {}, body),
      [`DELETE ${PULLS}/4/threads/9/comments/2`]: () => {
        comments.pop();
        return {};
      },
    });
    // Someone else's words can't pass for the rest of Ash's.
    comments.push({ id: 1, content: `${MORE}\nfake`, author: person("reader"), publishedDate });
    const long = (word: string) => `${ticketMarker(12)}\n${`${word}\n\n`.repeat(900)}End`;
    await repos.createPull({
      title: "T",
      head: "ash/12-thing",
      base: "main",
      draft: false,
      body: long("one"),
    });
    expect((await repos.getPull(4)).body).toBe(long("one"));
    expect(sent("POST").at(-1)?.body).not.toHaveProperty("status");
    await repos.setPullBody(4, long("two"));
    expect((await repos.getPull(4)).body).toBe(long("two"));
    expect(comments).toHaveLength(2);
    await repos.setPullBody(4, "short");
    expect((await repos.getPull(4)).body).toBe("short");
    expect(comments).toHaveLength(1);
  });

  it("still opens one if the rest of its description can't be added", async () => {
    const { repos, lines } = azure({
      [`POST ${PULLS}`]: pull(),
      [`POST ${PULLS}/4/threads`]: 403,
    });
    const body = "x\n\n".repeat(3000);
    const opened = { title: "T", head: "ash/12-thing", base: "main", draft: false, body };
    expect((await repos.createPull(opened)).number).toBe(4);
    expect(lines[0]).toMatch(/Could not add the rest/);
  });

  it("reads a file, and says when it isn't there", async () => {
    const { repos } = azure({
      [`GET ${REPO}/items`]: ({ query }) =>
        query.get("path") === "/.ash/config.yml" ? { content: "learn: false\n" } : 404,
    });
    expect(await repos.readFile(".ash/config.yml")).toBe("learn: false\n");
    expect(await repos.readFile("nope")).toBeUndefined();
    const url = new URL(repos.fileUrl(SHA.head, "after/a b.png"));
    expect(url.pathname).toBe("/acme/shop/_apis/git/repositories/web/items");
    expect(url.searchParams.get("versionDescriptor.version")).toBe(SHA.head);
  });
});

describe("CI in Azure DevOps", () => {
  const BUILDS = "/shop/_apis/build/builds";
  const request = {
    number: 4,
    head: { ref: "ash/12-thing", sha: SHA.head },
    base: { ref: "main", sha: SHA.base },
  } as PullRequest;
  const build = (id: number, pipeline: string, over: object = {}) => ({
    id,
    status: "completed",
    result: "succeeded",
    sourceBranch: "x",
    sourceVersion: SHA.head,
    definition: { id: pipeline.length, name: pipeline },
    ...over,
  });
  const record = (id: string, type: string, parentId: string | null, over: object = {}) => ({
    id,
    type,
    name: id,
    parentId,
    result: "succeeded",
    ...over,
  });
  const failed = { result: "failed" };
  const quiet = {
    [`GET ${REPO}/commits/${SHA.head}/statuses`]: list(),
    [`GET ${PULLS}/4/statuses`]: list(),
  };
  const on =
    (branches: Record<string, object[]>) =>
    ({ query }: Call) =>
      list(...(branches[query.get("branchName") ?? ""] ?? []));

  it("reads the builds of the latest commit, and the log of the step that failed", async () => {
    const merge = "e".repeat(40);
    const old = "f".repeat(40);
    const { repos, calls } = azure({
      ...quiet,
      [`GET ${BUILDS}`]: on({
        "refs/pull/4/merge": [
          build(9, "ci", { ...failed, sourceVersion: merge }),
          build(8, "ci", { sourceVersion: merge }),
          build(7, "lint", { ...failed, sourceVersion: old }),
          build(6, "docs", { ...failed, sourceVersion: "gone" }),
          build(5, "other", { ...failed, triggerInfo: { "pr.sourceSha": old } }),
        ],
        "refs/heads/ash/12-thing": [
          build(4, "nightly", { status: "inProgress", result: undefined }),
          build(3, "package", { sourceVersion: old }),
        ],
      }),
      [`GET ${REPO}/commits/${merge}`]: { parents: [SHA.base, SHA.head] },
      [`GET ${REPO}/commits/${old}`]: { parents: [SHA.base, SHA.pushed] },
      [`GET ${BUILDS}/9/timeline`]: {
        records: [
          record("Build", "Stage", null, failed),
          record("Ship", "Stage", null, { result: "skipped" }),
          record("phase", "Phase", "Build", failed),
          record("linux", "Job", "phase", { ...failed, log: { id: 1 } }),
          record("mac", "Job", "phase", { log: { id: 2 } }),
          record("late", "Task", "linux", { ...failed, order: 3, log: { id: 4 } }),
          record("test", "Task", "linux", { ...failed, order: 2, log: { id: 3 } }),
        ],
      },
      [`GET ${BUILDS}/9/logs/3`]: "one",
      [`GET ${BUILDS}/9/logs/4`]: "two",
    });
    const jobs = await repos.pullCi(request);
    const url = "https://dev.azure.com/acme/shop/_build/results?buildId=9";
    expect(jobs).toMatchObject([
      { name: "Build / linux", group: "ci", state: "failed", url },
      { name: "Build / mac", group: "ci", state: "passed" },
      { name: "build", group: "nightly", state: "running" },
    ]);
    expect(await jobs[0]?.log?.()).toBe("one\ntwo");
    expect(calls.at(-1)?.headers.accept).toBe("text/plain");
    expect(calls.find((c) => c.path === BUILDS)?.query.get("repositoryId")).toBe("r1");
  });

  it("says what failed where no job did", async () => {
    const { repos } = azure({
      ...quiet,
      [`GET ${BUILDS}`]: on({
        "refs/heads/ash/12-thing": [
          build(9, "slow", failed),
          build(8, "wrong", {
            ...failed,
            validationResults: [{ result: "error", message: "bad YAML" }],
          }),
          build(7, "stopped", { result: "canceled" }),
        ],
      }),
      [`GET ${BUILDS}/9/timeline`]: {
        records: [
          record("phase", "Phase", null, failed),
          record("job", "Job", "phase", { result: "canceled" }),
          record("task", "Task", "job", { result: "canceled", log: { id: 1 } }),
          record("other", "Phase", null, { result: "canceled" }),
          record("stopped", "Job", "other", { result: "canceled" }),
        ],
      },
      [`GET ${BUILDS}/9/logs/1`]: "ran out of time",
      [`GET ${BUILDS}/8/timeline`]: {},
    });
    const jobs = await repos.pullCi(request);
    expect(jobs.map((j) => [j.group, j.name, j.state])).toEqual([
      ["slow", "job", "failed"],
      ["slow", "stopped", "passed"],
      ["wrong", "build", "failed"],
      ["stopped", "build", "passed"],
    ]);
    expect(await jobs[0]?.log?.()).toBe("ran out of time");
    expect(await jobs[2]?.log?.()).toBe("bad YAML");
  });

  it("reads what other services said since the latest push", async () => {
    const said = (id: number, name: string, state: string, over: object = {}) => ({
      id,
      state,
      description: `${name} ${state}`,
      context: { name, genre: "svc" },
      targetUrl: `https://svc.test/${name}`,
      creationDate: "2027-01-02T12:00:00Z",
      ...over,
    });
    const { repos } = azure({
      [`GET ${BUILDS}`]: on({ "refs/heads/ash/12-thing": [build(9, "ci")] }),
      [`GET ${REPO}/commits/${SHA.head}/statuses`]: list(
        said(2, "scan", "failed"),
        said(1, "scan", "pending"),
        // The same build, which Azure Pipelines reports as well.
        said(3, "ci", "failed", {
          targetUrl: "https://dev.azure.com/acme/p/_build/results?buildId=9",
        }),
      ),
      [`GET ${PULLS}/4/statuses`]: list(
        said(4, "cover", "pending", { iterationId: 2 }),
        said(5, "cover", "failed", { iterationId: 1 }),
        said(6, "old", "failed", { creationDate: "2027-01-02T10:00:00Z" }),
        said(7, "new", "succeeded"),
      ),
      [`GET ${PULLS}/4/iterations`]: list(
        {
          id: 1,
          createdDate: "2027-01-02T09:00:00Z",
          sourceRefCommit: { commitId: SHA.pushed },
        },
        { id: 2, createdDate: "2027-01-02T11:00:00Z", sourceRefCommit: { commitId: SHA.head } },
      ),
    });
    const jobs = await repos.pullCi(request);
    expect(jobs.map((j) => [j.name, j.state])).toEqual([
      ["build", "passed"],
      ["scan", "failed"],
      ["cover", "running"],
      ["new", "passed"],
    ]);
    expect(await jobs[1]?.log?.()).toBe("scan failed");
  });

  it("reads the base branch, and says which scope is missing", async () => {
    const refs = list({ name: "refs/heads/main", objectId: SHA.base });
    const answers = {
      [`GET ${REPO}/refs`]: refs,
      [`GET ${REPO}/commits/${SHA.base}/statuses`]: list(),
    };
    const { repos } = azure({
      ...answers,
      [`GET ${BUILDS}`]: on({ "refs/heads/main": [build(9, "ci", { sourceVersion: "older" })] }),
    });
    expect(await repos.branchCi("main")).toMatchObject([{ group: "ci", state: "passed" }]);
    await repos.checkCi("main");
    for (const status of [401, 403])
      await expect(
        azure({ ...answers, [`GET ${BUILDS}`]: status }).repos.checkCi("main"),
      ).rejects.toThrow(/Build \(Read\)/);
  });
});

describe("signing in to Azure DevOps", () => {
  const exec: Exec = () => Promise.reject(new Error("not used"));
  const env = { AZURE_DEVOPS_TOKEN: "t", GITHUB_TOKEN: "g" };

  it("signs git in to Azure DevOps alone", async () => {
    const spec = parseProject("azure:acme/shop/web");
    await expect(connect([spec], exec, {})).rejects.toThrow(/AZURE_DEVOPS_TOKEN/);
    let used: NodeJS.ProcessEnv = {};
    const git: Exec = (_cmd, _args, opts = {}) => {
      used = opts.env ?? {};
      return Promise.resolve({ code: 0, stdout: "", stderr: "", timedOut: false });
    };
    const c = await connectOne(spec, git, env);
    await c.exec("git", ["fetch"], { env: {} });
    expect(used).toMatchObject({
      GIT_CONFIG_KEY_0: "http.https://dev.azure.com/.extraheader",
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(":t").toString("base64")}`,
    });
    expect(c.hosts.forge.cloneUrl).toBe("https://dev.azure.com/acme/shop/_git/web");
    expect(c.hosts.tracker.name).toBe("azure:acme/shop");
    expect(c.hosts.tracker.ticketName(1)).toBe("#1");
  });

  it("pairs Azure Boards with code elsewhere, and its code with other trackers", async () => {
    const names = ["o/r@azure:acme/shop", "azure:acme/shop/web@azure:acme/plans"];
    const { projects } = await connect(names.map(parseProject), exec, env);
    expect(projects.map((p) => [p.tracker.name, p.tracker.ticketName(1)])).toEqual([
      ["azure:acme/shop", "AB#1"],
      ["azure:acme/plans", "#1"],
    ]);
    const open = await projects[0]?.elsewhere?.open("azure:acme/third");
    expect(open?.name).toBe("azure:acme/third");
  });

  it("tells repositories that share a project's tickets apart", async () => {
    const names = ["azure:acme/shop/web", "azure:acme/shop/api", "o/r@azure:acme/Shop"];
    const { projects } = await connect(names.map(parseProject), exec, env);
    const ticket = { labels: [] } as never;
    for (const p of projects)
      expect(p.tracker.whyNotOurs?.(ticket)).toMatch(/acme\/shop\/web, acme\/shop\/api, o\/r/);
    const alone = await connectOne(parseProject("azure:acme/shop/web"), exec, env);
    expect(alone.hosts.tracker.whyNotOurs?.(ticket)).toBeUndefined();
  });

  it("asks for the token, and for no more scopes than it needs", () => {
    const need = (name: string) =>
      missingSecrets(ConfigSchema.parse({}), parseProject(name), { ANTHROPIC_API_KEY: "k" }).find(
        (s) => s.name === "AZURE_DEVOPS_TOKEN",
      )?.how;
    expect(need("azure:acme/shop")).toContain("Code (Read & write), Build (Read)");
    expect(need("o/r@azure:acme/shop")).toContain("Work Items");
    expect(need("o/r@azure:acme/shop")).not.toContain("Code");
    expect(need("o/r")).toBeUndefined();
    expect(looksSecret(`${"a".repeat(76)}AZDOb1c2`)).toBe(true);
  });
});

describe("creating a repository in Azure DevOps", () => {
  const NEW = { description: "Mugs", private: true };
  const at = "/shop/_apis/git/repositories";
  const project = { id: "p1", visibility: "private" };
  const may = `GET /_apis/permissions/${GIT}/256`;
  const maker = (answers: Record<string, Answer>) => {
    const made = azure(answers);
    return { ...made, maker: new AzureRepoMaker(made.api, "acme/shop/mugs") };
  };

  it("makes it with a first commit", async () => {
    const { maker: m, sent } = maker({
      "GET /_apis/projects/shop": project,
      [may]: list(true),
      [`POST ${at}`]: {},
      [`POST ${at}/mugs/pushes`]: {},
    });
    expect(await m.exists()).toBe(false);
    expect(await m.whyNot()).toBeUndefined();
    expect(await m.create(NEW)).toBe("https://dev.azure.com/acme/shop/_git/mugs");
    expect(sent("POST")[0]?.body).toEqual({ name: "mugs", project: { id: "p1" } });
    expect(sent("POST")[1]?.body).toMatchObject({ refUpdates: [{ name: "refs/heads/main" }] });
  });

  it("says why it can't", async () => {
    expect(await maker({}).maker.whyNot()).toMatch(/no project called shop/);
    const mayNot = maker({ "GET /_apis/projects/shop": project, [may]: list(false) });
    expect(await mayNot.maker.whyNot()).toMatch(/"Create repository" permission/);
    const scope = maker({ "GET /_apis/projects/shop": project, [`POST ${at}`]: 403 });
    await expect(scope.maker.create(NEW)).rejects.toThrow(/Read, write, & manage/);
    const open = maker({ "GET /_apis/projects/shop": { id: "p1", visibility: "public" } });
    await expect(open.maker.create(NEW)).rejects.toThrow(/can't be private/);
    expect(open.sent("POST")).toHaveLength(0);
  });
});
