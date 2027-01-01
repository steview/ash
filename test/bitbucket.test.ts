import { fail } from "node:assert";
import { describe, expect, it } from "vitest";
import { Bitbucket, BitbucketError, BitbucketHost } from "../src/bitbucket/host.js";
import { fromBitbucket, toBitbucket } from "../src/bitbucket/markdown.js";
import { BitbucketRepoMaker } from "../src/bitbucket/repos.js";
import { connect, connectOne } from "../src/hosts/connect.js";
import { parseProject, parseTicket, projectName } from "../src/hosts/resolve.js";
import { ticketKeyOf, ticketMarker } from "../src/hosts/types.js";
import { parsePushes, pushesMarker } from "../src/learn/rules.js";
import { parseCatalog } from "../src/planning/catalog.js";
import { isAshComment, MARKERS } from "../src/run/phase.js";
import { findTemplate } from "../src/project/conventions.js";
import { doctor } from "../src/project/doctor.js";
import type { Exec } from "../src/util/exec.js";

const API = "https://api.bitbucket.org/2.0";
const REPO = "/repositories/acme/shop";
const SHA = { head: "a".repeat(40), base: "b".repeat(40) };

interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
  headers: Record<string, string>;
}

/** Answers by `METHOD /path`, where a number is a status with an error, and text is sent as it is. */
function bitbucket(answers: Record<string, unknown>) {
  const calls: Call[] = [];
  const f = ((url: string, init: RequestInit) => {
    const at = new URL(url);
    const method = init.method ?? "GET";
    const path = at.pathname.replace("/2.0", "");
    const headers = init.headers as Record<string, string>;
    const sent = init.body as string | undefined;
    const body =
      sent && headers["content-type"] === "application/json" ? (JSON.parse(sent) as unknown) : sent;
    calls.push({ method, path, query: at.searchParams, body, headers });
    const page = at.searchParams.get("page");
    const answer = answers[`${method} ${path}${page ? `?page=${page}` : ""}`] ?? 404;
    return Promise.resolve(
      typeof answer === "number"
        ? new Response(JSON.stringify({ type: "error" }), { status: answer })
        : new Response(typeof answer === "string" ? answer : JSON.stringify(answer)),
    );
  }) as unknown as typeof fetch;
  const lines: string[] = [];
  const bb = new Bitbucket("secret", f);
  return { bb, host: new BitbucketHost(bb, "acme/shop", (l) => lines.push(l)), calls, lines };
}

const page = (...values: unknown[]) => ({ values, pagelen: 50 });
const side = (name: string, hash: string, uuid = "{shop}") => ({
  branch: { name },
  commit: { hash },
  repository: { uuid },
});
const pull = (over: object = {}) => ({
  id: 4,
  title: "(ASH-7) Thing",
  description: "[ash:ticket ash-7]: #\n\nbody",
  state: "OPEN",
  draft: true,
  created_on: "2027-01-01T10:00:00+00:00",
  updated_on: "2027-01-01T12:00:00+00:00",
  source: side("ash/ash-7-thing", SHA.head),
  destination: side("main", SHA.base),
  reviewers: [{ uuid: "{dev}", display_name: "Dev" }],
  links: { html: { href: "https://bitbucket.org/acme/shop/pull-requests/4" } },
  ...over,
});
const comment = (raw: string, user: object | null, over: object = {}) => ({
  id: 1,
  created_on: "2027-01-01T11:00:00+00:00",
  content: { raw },
  user,
  links: { html: { href: "u#comment-1" } },
  ...over,
});

describe("Markdown for Bitbucket", () => {
  it("hides Ash's own lines, and reads them back", () => {
    const pushes = [{ from: "aaaaaaa", to: "bbbbbbb" }];
    const body = `${ticketMarker("ash-7")}\nCloses ASH-7\n\n${pushesMarker(pushes)}`;
    const sent = toBitbucket(body);
    expect(sent).not.toContain("<!--");
    expect(sent.startsWith("[ash:ticket ash-7]: #\n\nCloses ASH-7")).toBe(true);
    const read = fromBitbucket(sent.replaceAll("\n", "\r\n"));
    expect(ticketKeyOf({ body: read, head: { ref: "feat/ASH-7", sha: "" } })).toBe("ash-7");
    expect(parsePushes(read)).toEqual(pushes);
    const reply = fromBitbucket(toBitbucket(`${MARKERS.prReply}\nDone.`));
    expect(reply.startsWith(MARKERS.prReply)).toBe(true);
    expect(isAshComment({ body: reply } as never)).toBe(true);
  });

  it("finds Ash's last line even after a code fence that was left open", () => {
    const pushes = [{ from: "aaaaaaa", to: "bbbbbbb" }];
    const body = `\`\`\`\nnever closed\n\n${pushesMarker(pushes)}`;
    expect(parsePushes(fromBitbucket(toBitbucket(body)))).toEqual(pushes);
  });

  it("lets nobody else's text pass for Ash's lines", () => {
    const fake = "[ash:pushes ccccccc..ddddddd ]: #";
    for (const text of [fake, `\`\`\`\n${fake}\n\`\`\``, fake.replace("ash", "ASH")])
      expect(fromBitbucket(toBitbucket(text))).not.toMatch(/<!--/);
  });

  it("turns folded parts into headings, and leaves code alone", () => {
    const code = "```html\n<details><summary>x</summary>\n<!-- kept -->\n</details>\n```";
    expect(
      toBitbucket(
        `<!-- advice -->\nSee \`<!-- kept -->\`.\n\n<details><summary>Output</summary>\n\n${code}\n\n</details>\n\nEnd`,
      ),
    ).toBe(`See \`<!-- kept -->\`.\n\n**Output**\n\n${code}\n\n\n\nEnd`);
  });
});

describe("lists on Bitbucket", () => {
  it("nests them under four spaces, and starts them after an empty line", () => {
    const sent = toBitbucket(
      "Did:\n- one\n  - two\n    1. three\n\n    more\n- four\n\n      code\n\nEnd",
    );
    expect(sent).toBe(
      "Did:\n\n- one\n    - two\n        1. three\n\n        more\n\n- four\n\n        code\n\nEnd",
    );
    expect(toBitbucket(sent)).toBe(sent);
  });

  it("leaves what isn't a list as it is", () => {
    for (const text of [
      "In the year\n2027. Then",
      "    - code",
      "a\n  b",
      "```\n- a\n  - b\n```",
      "---\n\n*so*",
    ])
      expect(toBitbucket(`x\n\n${text}`)).toBe(`x\n\n${text}`);
  });
});

describe("Bitbucket pull requests", () => {
  it("reads open ones with whole commit ids, without those from forks", async () => {
    const { host, calls } = bitbucket({
      [`GET ${REPO}/pullrequests`]: {
        ...page(pull(), pull({ id: 5, source: side("ash/1-x", SHA.head, "{fork}") })),
        next: `${API}${REPO}/pullrequests?page=2`,
      },
      [`GET ${REPO}/pullrequests?page=2`]: page(
        pull({ id: 6 }),
        pull({ id: 7, source: { ...side("x", ""), repository: null, commit: null } }),
      ),
    });
    const open = await host.openPulls();
    expect(open.map((p) => p.number)).toEqual([4, 6]);
    expect(open[0]).toMatchObject({
      draft: true,
      head: { ref: "ash/ash-7-thing", sha: SHA.head },
      base: { ref: "main", sha: SHA.base },
      closed_at: null,
      merged_at: null,
      fork: false,
    });
    expect(ticketKeyOf(open[0] ?? fail())).toBe("ash-7");
    expect(calls[0]?.headers.authorization).toBe("Bearer secret");
    expect(calls[0]?.query.get("pagelen")).toBe("50");
    expect(calls[0]?.query.get("fields")).toContain("+values.source.commit.parents.hash");
  });

  it("never sends the token anywhere but the API", async () => {
    const { host, calls } = bitbucket({
      [`GET ${REPO}/pullrequests`]: { ...page(pull()), next: "https://evil.test/2.0/x" },
    });
    expect(await host.openPulls()).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });

  it("says when finished ones were closed, and whether they were merged", async () => {
    const closed_on = "2027-01-01T11:30:00+00:00";
    const { host } = bitbucket({
      [`GET ${REPO}/pullrequests`]: page(
        pull({ state: "MERGED", closed_on }),
        pull({ id: 5, state: "DECLINED" }),
      ),
    });
    const [merged, declined] = await host.closedPulls();
    expect(merged).toMatchObject({ closed_at: closed_on, merged_at: closed_on });
    expect(declined).toMatchObject({ closed_at: "2027-01-01T12:00:00+00:00", merged_at: null });
  });

  it("looks for conflicts again only once a branch has moved", async () => {
    const answers: Record<string, unknown> = {
      [`GET ${REPO}/pullrequests/4`]: pull(),
      [`GET ${REPO}/pullrequests/4/conflicts`]: page({ path: "a.ts", scenario: "content" }),
    };
    const { host, calls } = bitbucket(answers);
    const asked = () => calls.filter((c) => c.path.endsWith("/conflicts")).length;
    expect((await host.getPull(4)).mergeable).toBe(false);
    expect((await host.getPull(4)).mergeable).toBe(false);
    expect(asked()).toBe(1);
    answers[`GET ${REPO}/pullrequests/4`] = pull({ source: side("x", "c".repeat(40)) });
    answers[`GET ${REPO}/pullrequests/4/conflicts`] = page();
    expect((await host.getPull(4)).mergeable).toBe(true);
    expect(asked()).toBe(2);
    answers[`GET ${REPO}/pullrequests/4`] = pull({ source: side("x", "d".repeat(40)) });
    answers[`GET ${REPO}/pullrequests/4/conflicts`] = 404;
    expect((await host.getPull(4)).mergeable).toBeNull();
  });

  it("looks up a commit's whole id if it is given a short one", async () => {
    const { host } = bitbucket({
      [`GET ${REPO}/pullrequests/4`]: pull({ source: side("x", "aaaaaaaaaaaa"), state: "MERGED" }),
      [`GET ${REPO}/commit/aaaaaaaaaaaa`]: { hash: SHA.head },
    });
    expect((await host.getPull(4)).head.sha).toBe(SHA.head);
    const gone = bitbucket({
      [`GET ${REPO}/pullrequests/4`]: pull({ source: side("x", "aaaaaaaaaaaa") }),
    });
    expect(await gone.host.getPull(4)).toMatchObject({
      head: { sha: "aaaaaaaaaaaa" },
      mergeable: null,
    });
  });

  it("opens one, and keeps its title, draft and reviewers when it rewrites the text", async () => {
    const { host, calls } = bitbucket({
      [`POST ${REPO}/pullrequests`]: pull(),
      [`GET ${REPO}/pullrequests/4`]: pull(),
      [`PUT ${REPO}/pullrequests/4`]: pull(),
    });
    await host.createPull({
      title: "T",
      head: "ash/ash-7-thing",
      base: "main",
      draft: true,
      body: `${ticketMarker("ash-7")}\nB`,
    });
    expect(calls[0]?.body).toEqual({
      title: "T",
      description: "[ash:ticket ash-7]: #\n\nB",
      source: { branch: { name: "ash/ash-7-thing" } },
      destination: { branch: { name: "main" } },
      draft: true,
      close_source_branch: true,
    });
    await host.setPullBody(4, "New");
    expect(calls.at(-1)?.body).toEqual({
      title: "(ASH-7) Thing",
      description: "New",
      draft: true,
      reviewers: [{ uuid: "{dev}" }],
    });
  });

  it("reads a file as it is, and says when it isn't there", async () => {
    const { host } = bitbucket({ [`GET ${REPO}/src/HEAD/.ash/config.yml`]: "learn: false\n" });
    expect(await host.readFile(".ash/config.yml")).toBe("learn: false\n");
    expect(await host.readFile("nope")).toBeUndefined();
    expect(host.fileUrl("abc", "after/a.png")).toBe(
      "https://bitbucket.org/acme/shop/raw/abc/after/a.png",
    );
  });
});

describe("who Ash listens to on Bitbucket", () => {
  const person = (name: string, type = "user") => ({
    uuid: `{${name}}`,
    nickname: name,
    display_name: name.toUpperCase(),
    type,
  });
  const PEOPLE = "GET /workspaces/acme/permissions/repositories/shop";
  const COMMENTS = `GET ${REPO}/pullrequests/4/comments`;

  it("listens to people who can push, and to its own access token", async () => {
    const { host, lines } = bitbucket({
      "GET /user": person("ash", "app_user"),
      [PEOPLE]: page(
        { permission: "admin", user: person("owner") },
        { permission: "write", user: person("dev") },
        { permission: "read", user: person("reader") },
      ),
      [COMMENTS]: page(
        comment("owner", person("owner")),
        comment("dev", person("dev"), { inline: { path: "a.ts", to: 9, from: null } }),
        comment("reader", person("reader")),
        comment("visitor", person("visitor")),
        comment("gone", null),
        comment("app", person("lint", "app_user")),
        comment("[ash:pr-reply]: #\n\nmine", person("ash", "app_user")),
        comment("", person("dev"), { deleted: true }),
        comment("not sent yet", person("dev"), { pending: true }),
      ),
    });
    const said = await host.conversation(4);
    expect(said.comments.map((c) => c.body)).toEqual(["owner", `${MARKERS.prReply}\n\nmine`]);
    expect(said.comments[1]?.user?.login).toBe("ash[bot]");
    expect(said.lineComments).toMatchObject([
      { body: "dev", path: "a.ts", line: 9, original_line: null, user: { login: "dev" } },
    ]);
    expect(lines).toEqual([
      "bitbucket:acme/shop#4: left out 4 comments from people who can't write to the project: reader, visitor, a deleted account, lint[bot]",
    ]);
  });

  it("stops if it isn't allowed to know who can push", async () => {
    const { host } = bitbucket({ [PEOPLE]: 403, [COMMENTS]: page(comment("x", person("dev"))) });
    await expect(host.conversation(4)).rejects.toThrow(/admin permission/);
    await expect(host.checkAccess()).rejects.toThrow(/admin permission/);
    const exec: Exec = () => Promise.resolve({ code: 0, stdout: "", stderr: "", timedOut: false });
    Object.assign(host, { openPulls: () => Promise.resolve([]) });
    const tracker = {
      name: "jira:ASH",
      issuesWithLabel: () => Promise.resolve([]),
      linksNote: () => Promise.resolve("its own"),
    } as never;
    const report = await doctor({
      exec,
      env: {},
      nodeVersion: "24.0.0",
      hosts: { tracker, forge: host },
    });
    expect(report.findings.filter((x) => x.status === "fail").map((x) => x.what)).toContainEqual(
      expect.stringMatching(/admin permission/),
    );
  });
});

describe("naming and signing in to Bitbucket", () => {
  const exec = () => Promise.reject(new Error("not used"));

  it("reads projects and tickets, and asks where the tickets are", () => {
    const spec = parseProject("bitbucket:acme/shop@jira:ash");
    expect(spec).toEqual({
      forge: "bitbucket",
      path: "acme/shop",
      tickets: { kind: "jira", key: "ASH" },
    });
    expect(projectName(spec)).toBe("bitbucket:acme/shop@jira:ASH");
    expect(parseTicket("jira:ASH-3", "bitbucket:acme/shop")).toEqual({ project: spec, number: 3 });
    expect(() => parseProject("bitbucket:a/b/c")).toThrow(/bitbucket:workspace\/name/);
    expect(() => parseTicket("bitbucket:acme/shop#3")).toThrow(/no tickets of its own.*@jira/);
  });

  it("signs git in to Bitbucket alone, and reads code without tickets", async () => {
    await expect(connect([parseProject("bitbucket:acme/shop")], exec, {})).rejects.toThrow(
      /BITBUCKET_TOKEN/,
    );
    let env: NodeJS.ProcessEnv = {};
    const git: Exec = (_cmd, _args, opts = {}) => {
      env = opts.env ?? {};
      return Promise.resolve({ code: 0, stdout: "", stderr: "", timedOut: false });
    };
    const c = await connectOne(parseProject("bitbucket:acme/shop"), git, { BITBUCKET_TOKEN: "t" });
    await c.exec("git", ["fetch"], { env: {} });
    expect(env).toMatchObject({
      GIT_CONFIG_KEY_0: "http.https://bitbucket.org/.extraheader",
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from("x-bitbucket-api-token-auth:t").toString("base64")}`,
    });
    expect(c.hosts.forge.cloneUrl).toBe("https://bitbucket.org/acme/shop.git");
    expect(() => c.hosts.tracker).toThrow(/bitbucket:acme\/shop@jira:PROJECT/);
  });

  it("knows its repositories in a catalog, and its pull request template", () => {
    const suite = parseCatalog(
      `apiVersion: backstage.io/v1alpha1
kind: Component
metadata:
  name: shop
  annotations:
    backstage.io/source-location: url:https://bitbucket.org/acme/shop/src/main/web/
    ash-tickets: jira:SHOP
spec: { type: website, lifecycle: production, owner: acme }
`,
      {},
    );
    expect(suite.repos[0]?.project).toEqual(parseProject("bitbucket:acme/shop@jira:SHOP"));
    expect(findTemplate("bitbucket", [".bitbucket/pull_request_template.md"])).toBe(
      ".bitbucket/pull_request_template.md",
    );
  });
});

describe("creating a Bitbucket repository", () => {
  const NEW = { description: "Mugs", private: true };

  it("makes it with a first commit", async () => {
    const { bb, calls } = bitbucket({
      [`POST ${REPO}`]: {},
      [`POST ${REPO}/src`]: "",
      "GET /user/workspaces/acme/permission": { permission: "owner" },
    });
    const maker = new BitbucketRepoMaker(bb, "acme/shop");
    expect(await maker.exists()).toBe(false);
    expect(await maker.whyNot()).toBeUndefined();
    expect(await maker.create(NEW)).toBe("https://bitbucket.org/acme/shop");
    expect(calls.at(-2)?.body).toEqual({ scm: "git", is_private: true, description: "Mugs" });
    expect(new URLSearchParams(calls.at(-1)?.body as string).get("branch")).toBe("main");
  });

  it("waits for Bitbucket to find the new repository before the first commit", async () => {
    const slow = (misses: number) => {
      const { bb, calls } = bitbucket({ [`POST ${REPO}`]: {}, [`POST ${REPO}/src`]: "" });
      const text = bb.text.bind(bb);
      bb.text = (method, path, body) =>
        path.endsWith("/src") && misses-- > 0
          ? Promise.reject(new BitbucketError(404, method, path, "no such repository"))
          : text(method, path, body);
      const waits: number[] = [];
      const maker = new BitbucketRepoMaker(bb, "acme/shop", (ms) => {
        waits.push(ms);
        return Promise.resolve();
      });
      return { maker, calls, waits };
    };
    const soon = slow(2);
    expect(await soon.maker.create(NEW)).toBe("https://bitbucket.org/acme/shop");
    expect(soon.waits).toEqual([1000, 2000]);
    expect(soon.calls.map((c) => c.path)).toEqual([REPO, `${REPO}/src`]);
    await expect(slow(99).maker.create(NEW)).rejects.toThrow(/wouldn't take a first commit/);
  });

  it("says why it can't", async () => {
    const maker = new BitbucketRepoMaker(bitbucket({ [`POST ${REPO}`]: 403 }).bb, "acme/shop");
    expect(await maker.whyNot()).toMatch(/no workspace called acme/);
    await expect(maker.create(NEW)).rejects.toThrow(/admin:repository:bitbucket/);
  });

  it("explains that a repository needs a project", async () => {
    const refuse = (() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            error: { message: "project: You can't create repositories under this project." },
          }),
          { status: 400 },
        ),
      )) as unknown as typeof fetch;
    const maker = new BitbucketRepoMaker(new Bitbucket("secret", refuse), "acme/shop");
    await expect(maker.create(NEW)).rejects.toThrow(/has no project yet/);
  });
});
