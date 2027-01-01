import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GitHub } from "../src/github/client.js";
import { GitHubRepoMaker } from "../src/github/repos.js";
import { GitLab } from "../src/gitlab/host.js";
import { GitLabRepoMaker } from "../src/gitlab/repos.js";
import { parseCatalog, readComponents, renderCatalog } from "../src/planning/catalog.js";
import { answer, parseQuestions, renderAnswers } from "../src/planning/questions.js";
import { foldersFor } from "../src/planning/repos.js";
import { makeSuite, readProposal, type SuiteOptions } from "../src/planning/suite.js";
import { plain } from "../src/planning/text.js";
import { Cancelled } from "../src/project/prompter.js";
import { parseProject } from "../src/hosts/resolve.js";
import { Answers, Bench } from "./planning-fakes.js";

const SHOP = `# The shop
apiVersion: backstage.io/v1alpha1
kind: System
metadata:
  name: shop
  description: Sells mugs online
  annotations:
    ash-epics: component:shop-web
spec:
  owner: acme
---
apiVersion: backstage.io/v1alpha1
kind: Component
metadata:
  name: shop-web
  description: The website customers buy from
  annotations:
    backstage.io/source-location: url:https://github.com/acme/shop-web/
    ash-tickets: linear:SHOP
    team.example/pager: "123" # who to call
spec:
  type: website
  lifecycle: production
  owner: acme
  system: shop
  dependsOn:
    - component:shop-api
    - resource:default/images
---
apiVersion: backstage.io/v1alpha1
kind: Component
metadata:
  name: shop-api
  annotations:
    backstage.io/source-location: url:https://gitlab.com/acme/shop/api/-/tree/main/src/
spec:
  type: service
  lifecycle: experimental
  owner: acme
`;

describe("the catalog file", () => {
  it("lists repositories with their hosts, trackers and what they use", () => {
    const suite = parseCatalog(SHOP, {});
    expect(suite).toMatchObject({ name: "shop", owner: "acme", epics: "shop-web" });
    expect(suite.repos[0]).toMatchObject({
      name: "shop-web",
      project: { forge: "github", path: "acme/shop-web", tickets: { kind: "linear", key: "SHOP" } },
      dependsOn: ["shop-api"],
    });
    expect(suite.repos[1]).toMatchObject({
      project: { forge: "gitlab", path: "acme/shop/api" },
      lifecycle: "experimental",
    });
  });

  it("reads back what it writes, and leaves alone what it doesn't use", () => {
    const suite = parseCatalog(SHOP, {});
    const web = suite.repos[0];
    if (!web) throw new Error("no web");
    web.description = "Where customers buy";
    const text = renderCatalog(suite, SHOP, [], {});
    expect(parseCatalog(text, {})).toEqual(suite);
    expect(text).toContain("# The shop");
    expect(text).toContain('team.example/pager: "123" # who to call');
    expect(text).toContain("resource:default/images");
    expect(text).toContain("url:https://gitlab.com/acme/shop/api/-/tree/main/src/");
    // Writing it again changes nothing.
    expect(renderCatalog(suite, text, [], {})).toBe(text);
  });

  it("starts from a repository's own file, and drops repositories no longer listed", () => {
    const suite = parseCatalog(SHOP, {});
    suite.repos = suite.repos.slice(0, 1).map((r) => ({ ...r, dependsOn: [] }));
    expect(renderCatalog(suite, "", [SHOP], {})).toContain("who to call");
    const text = renderCatalog(suite, SHOP, [], {});
    expect(text).toContain("resource:default/images");
    expect(text).not.toContain("shop-api");
  });

  it("says what is wrong with a file it can't use", () => {
    expect(() => parseCatalog("kind: System", {})).toThrow(/no repositories/);
    const lost = SHOP.replace("url:https://github.com/acme/shop-web/", "url:https://x.test/a/b/");
    expect(() => parseCatalog(lost, {})).toThrow(/shop-web is at url:https:\/\/x.test/);
    expect(readComponents(lost, {}).map((r) => r.name)).toEqual(["shop-api"]);
    expect(() => parseCatalog("a: [", {})).toThrow();
    expect(() => parseCatalog(SHOP.replace("linear:SHOP", "jira"), {})).toThrow(/linear:TEAM/);
    expect(() => parseCatalog(SHOP.replace("component:shop-web", "nope"), {})).toThrow(/ash-epics/);
  });

  it("knows a GitLab server of your own", () => {
    const text = SHOP.replace("https://gitlab.com/", "https://git.acme.test/");
    expect(parseCatalog(text, { GITLAB_URL: "https://git.acme.test/" }).repos[1]?.project).toEqual({
      forge: "gitlab",
      path: "acme/shop/api",
    });
  });
});

describe("questions", () => {
  const questions = parseQuestions(
    JSON.stringify({
      questions: [
        { question: "Which?", options: [{ label: "A" }, { label: "B" }], recommended: 1 },
        { question: "Name?" },
      ],
    }),
  );

  it("take a choice, or words of your own", async () => {
    const picked = await answer(questions, new Answers(["0", "Bob"]));
    expect(picked.map((a) => a.answer)).toEqual(["A", "Bob"]);
    const typed = await answer(questions, new Answers(["other", "Both", "Bob"]));
    expect(typed[0]).toEqual({ question: "Which?", answer: "Both", asked: true });
  });

  it("take the recommended answer when nobody is there, and say so", async () => {
    const answers = await answer(questions, undefined);
    expect(answers[0]).toMatchObject({ answer: "B", asked: false });
    expect(answers[1]?.answer).toContain("say what you assumed");
    expect(renderAnswers(answers)).toContain("Nobody was asked");
  });

  it("can't rewrite the terminal", () => {
    expect(plain("a\u001b[2Jb\u0007\r\nc\u202e")).toBe("a[2Jb\nc");
  });
});

it("gives repositories that share a name folders of their own", () => {
  const p = ["acme/api", "gitlab:other/api", "acme/web"].map(parseProject);
  expect(foldersFor(p)).toEqual(["github-acme-api", "gitlab-other-api", "web"]);
});

describe("a proposal", () => {
  const repo = { name: "web", description: "The website" };
  const read = (o: object) => readProposal(JSON.stringify(o), [parseProject("acme/web")]);

  it("must hang together", () => {
    expect(read({ name: "shop", repositories: [repo] })).toHaveProperty("value");
    const problems = (o: object) => {
      const r = read(o);
      return "problems" in r ? r.problems.join("\n") : "";
    };
    expect(problems({ name: "The Shop", repositories: [repo] })).toContain('write "the-shop"');
    expect(problems({ name: "shop", repositories: [repo, repo] })).toContain("listed twice");
    expect(problems({ name: "shop", repositories: [{ ...repo, dependsOn: ["api"] }] })).toContain(
      "isn't on the list",
    );
    expect(
      problems({ name: "shop", repositories: [{ ...repo, repository: "acme/other" }] }),
    ).toContain("leave");
    expect(problems({ name: "shop", repositories: [] })).toContain("at least one");
    expect(readProposal("{", [])).toHaveProperty("problems");
    expect(readProposal("", [])).toHaveProperty("problems");
  });
});

/** The whole command, with real git and the agent's shell command run here. */
describe("ash suite", () => {
  let bench: Bench;
  let file: string;
  const options = (o: Partial<SuiteOptions> = {}): SuiteOptions => ({
    file,
    from: [],
    repos: [],
    ...o,
  });
  const web = { name: "shop-web", description: "The website", type: "website" };
  const api = { name: "shop-api", description: "Stock and orders", why: "The app uses it too" };
  const result = (...repositories: object[]) =>
    `cat > /ash/out/suite.json <<'EOF'\n${JSON.stringify({ name: "shop", description: "Sells mugs", repositories })}\nEOF\n`;
  const ASK = `cat > /ash/out/questions.json <<'EOF'\n${JSON.stringify({
    questions: [
      { question: "One app?", why: "It matters", options: [{ label: "Yes" }, { label: "No" }] },
    ],
  })}\nEOF\n`;

  beforeEach(async () => {
    bench = await Bench.make();
    file = join(bench.dir, "catalog-info.yaml");
  });

  it("turns an idea into a list, asking what it needs to know", async () => {
    const ask = new Answers(["A mug shop", "1", "acme", "save", "no", "private"]);
    const script = `if grep -q 'A mug shop' /ash/in/idea.md && grep -qs 'No' /ash/in/answers.md; then ${result({ ...web, dependsOn: ["shop-api"] }, api)} else ${ASK} fi`;
    expect(await makeSuite(options(), bench.deps(script, ask))).toBe(true);
    const suite = parseCatalog(await readFile(file, "utf8"), {});
    expect(suite.repos.map((r) => r.project.path)).toEqual(["acme/shop-web", "acme/shop-api"]);
    expect(suite.repos[0]?.dependsOn).toEqual(["shop-api"]);
    expect(ask.notes.join()).toContain("doesn't exist yet");
    expect(ask.notes.join()).toContain("The app uses it too");
    // One repository at a time, and only the one with a yes.
    expect(bench.created).toEqual([
      { path: "acme/shop-api", description: "Stock and orders", private: true },
    ]);
    // Nothing but the agent's own hosts: the script agent has none.
    expect(bench.allowed.every((a) => a === "")).toBe(true);
  });

  it("reads the code of repositories there are, and keeps their own catalog file's fields", async () => {
    await bench.commit("acme/shop-web", {
      "package.json": "{}",
      "catalog-info.yaml": SHOP.split("---\n")[1] ?? "",
    });
    const script = `test -f /workspace/shop-web/package.json && grep -q 'in .*/shop-web' /ash/in/repositories.md && ! git -C /workspace/shop-web remote | grep -q . && ${result({ ...web, repository: "acme/shop-web" })}`;
    await makeSuite(options({ repos: ["acme/shop-web"] }), bench.deps(script));
    const text = await readFile(file, "utf8");
    expect(text).toContain("who to call");
    expect(parseCatalog(text, {}).repos[0]?.project.tickets?.key).toBe("SHOP");
    expect(bench.created).toEqual([]);
  });

  it("never creates a repository when nobody is there, or says why it can't", async () => {
    const deps = bench.deps(result(web));
    await makeSuite(options({ idea: "A shop", owner: "acme" }), deps);
    expect(bench.created).toEqual([]);
    expect(bench.said.join("\n")).toContain("never creates a repository unasked");
    bench.whyNot = "only owners of acme can create repositories in it.";
    const ask = new Answers(["save"]);
    await makeSuite(options({ idea: "A shop!" }), bench.deps(result(web), ask));
    expect(bench.said.join("\n")).toContain("Ash can't create it: only owners of acme");
    expect(bench.created).toEqual([]);
  });

  it("changes the list when asked, and sends unusable answers back", async () => {
    const ask = new Answers(["change", "Add an API", "save", "no", "no"]);
    // The first turn is unusable, the second has one repository, the third two.
    const script = `if [ "$TURN" = 1 ]; then echo '{' > /ash/out/suite.json; elif [ "$TURN" = 2 ]; then grep -q "valid JSON" $ASH_PROMPT || exit 1\n${result(web)}else grep -q 'Add an API' $ASH_PROMPT || exit 1\n${result(web, api)}fi`;
    await makeSuite(options({ idea: "A shop", owner: "acme" }), bench.deps(script, ask));
    expect(parseCatalog(await readFile(file, "utf8"), {}).repos).toHaveLength(2);
    expect(bench.agentRuns).toBe(3);
  });

  it("carries on after stopping at a question, without asking for the idea again", async () => {
    const stop = () => {
      throw new Cancelled("Stopped.");
    };
    const script = `if [ -f /ash/in/answers.md ]; then ${result(web)} else ${ASK} fi`;
    const first = new Answers(["A mug shop", stop]);
    await expect(makeSuite(options(), bench.deps(script, first))).rejects.toThrow(Cancelled);
    const second = new Answers(["0", "acme", "save", "no"]);
    expect(await makeSuite(options(), bench.deps(script, second))).toBe(true);
    expect(second.asked[0]).toBe("One app?");
    expect(bench.agentRuns).toBe(2);
  });

  it("says when a document can't be read, and what to give when there's nothing to go on", async () => {
    const pdf = join(bench.dir, "vision.pdf");
    await writeFile(pdf, "%PDF-1.7\n");
    await expect(makeSuite(options({ from: [pdf] }), bench.deps(""))).rejects.toThrow(/Markdown/);
    await expect(makeSuite(options(), bench.deps(""))).rejects.toThrow(/--idea/);
  });

  it("keeps the conversation when the agent fails", async () => {
    const o = options({ idea: "A shop", owner: "acme" });
    await expect(makeSuite(o, bench.deps("echo no credit >&2; exit 3"))).rejects.toThrow(
      /no credit.*carry on/,
    );
    expect(await makeSuite(o, bench.deps(result(web)))).toBe(true);
    expect(bench.said.join("\n")).toContain("Carrying on");
  });
});

describe("creating repositories", () => {
  const github = (replies: Record<string, unknown>, scopes?: string) => {
    const calls: { method: string; path: string; body: unknown }[] = [];
    vi.stubGlobal("fetch", (url: string, init: { method: string; body?: string }) => {
      const path = url.replace("https://api.github.com", "");
      calls.push({ method: init.method, path, body: init.body && JSON.parse(init.body) });
      const reply = replies[`${init.method} ${path}`];
      const status = typeof reply === "number" ? reply : reply === undefined ? 404 : 200;
      return Promise.resolve(
        new Response(JSON.stringify(status === 200 ? reply : {}), {
          status,
          headers: scopes === undefined ? {} : { "x-oauth-scopes": scopes },
        }),
      );
    });
    const make = (path: string, app = false) => {
      const [owner = "", name = ""] = path.split("/");
      return new GitHubRepoMaker(new GitHub("t"), { owner, name }, app);
    };
    return { calls, make };
  };
  const base = { "GET /rate_limit": {}, "GET /user": { login: "ada" } };

  it("goes in your own account, private unless you say otherwise", async () => {
    const { calls, make } = github(
      {
        ...base,
        "GET /users/ada": { type: "User" },
        "POST /user/repos": { html_url: "https://github.com/ada/x" },
      },
      "repo, workflow",
    );
    const repo = make("ada/x");
    expect(await repo.exists()).toBe(false);
    expect(await repo.whyNot()).toBeUndefined();
    await repo.create({ description: "X", private: true });
    expect(calls.at(-1)?.body).toMatchObject({ name: "x", private: true, auto_init: true });
  });

  it("says why it can't, and what would change that", async () => {
    const org = { ...base, "GET /users/acme": { type: "Organization" } };
    expect(await github(base).make("nobody/x").whyNot()).toContain("no account or organisation");
    expect(await github(org, "public_repo").make("acme/x").whyNot()).toContain('"repo" scope');
    expect(await github(org).make("acme/x").whyNot()).toContain("isn't a member of acme");
    const member = { ...org, "GET /user/memberships/orgs/acme": { role: "member" } };
    expect(
      await github({ ...member, "GET /orgs/acme": { members_can_create_repositories: false } })
        .make("acme/x")
        .whyNot(),
    ).toContain("only owners of acme");
    expect(
      await github({ ...member, "GET /orgs/acme": {} })
        .make("acme/x")
        .whyNot(),
    ).toBe(undefined);
    expect(
      await github({ ...base, "GET /users/bob": { type: "User" } })
        .make("bob/x")
        .whyNot(),
    ).toContain("someone else's account");
    expect(await github(org).make("acme/x", true).whyNot()).toContain("GitHub App");
    await expect(
      github({ ...org, "POST /orgs/acme/repos": 403 })
        .make("acme/x")
        .create({ description: "", private: true }),
    ).rejects.toThrow(/can't create repositories in acme.*Administration/);
  });

  it("follows a GitLab group's own setting", async () => {
    const gitlab = (replies: Record<string, unknown>) =>
      new GitLabRepoMaker(
        new GitLab("t", "https://gitlab.com", ((url: string) => {
          const reply = replies[url.replace("https://gitlab.com/api/v4", "")];
          return Promise.resolve(
            new Response(JSON.stringify(reply ?? {}), { status: reply ? 200 : 404 }),
          );
        }) as typeof fetch),
        "acme/shop/web",
      );
    const group = {
      "/namespaces/acme%2Fshop": { id: 4, kind: "group", path: "shop" },
      "/user": { id: 9, username: "ada" },
      "/groups/acme%2Fshop": { project_creation_level: "maintainer" },
    };
    const as = (access_level: number) => ({
      ...group,
      "/groups/acme%2Fshop/members/all/9": { access_level },
    });
    expect(await gitlab({}).whyNot()).toContain("no group called acme/shop");
    expect(await gitlab(as(30)).whyNot()).toContain("maintainer role");
    expect(await gitlab(as(40)).whyNot()).toBeUndefined();
    expect(await gitlab(group).exists()).toBe(false);
  });
});
