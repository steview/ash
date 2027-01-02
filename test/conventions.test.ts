import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  isTicketPull,
  ticketKeyOf,
  ticketMarker,
  ticketOfPull,
  type Comment,
  type Hosts,
  type NewPull,
  type PullRequest,
} from "../src/hosts/types.js";
import { parseConfig } from "../src/project/config.js";
import {
  branchFor,
  branchProblem,
  fillBody,
  findTemplate,
  pullTitle,
  ticketType,
  type TicketNames,
} from "../src/project/conventions.js";
import { prBody, runTicket, type RunRecord } from "../src/run/run.js";
import { exec, run, type Exec } from "../src/util/exec.js";
import { isWorker, parseRun, runLocally } from "./fake-container.js";

const defaults = parseConfig("").pulls;
const github: TicketNames = { ticket: "#12", key: "12", title: "Add serving sizes", labels: [] };
const linear: TicketNames = { ...github, ticket: "ASH-12", key: "ash-12", labels: ["Bug"] };

describe("names for branches and pull requests", () => {
  it("shows the ticket by default, whatever the tracker", () => {
    expect(branchFor(defaults, github)).toBe("ash/12-add-serving-sizes");
    expect(pullTitle(defaults, github)).toBe("(#12) Add serving sizes");
    expect(branchFor(defaults, linear)).toBe("ash/ash-12-add-serving-sizes");
    expect(pullTitle(defaults, linear)).toBe("(ASH-12) Add serving sizes");
  });

  it("follows the project's templates", () => {
    const { pulls } = parseConfig(`pulls:
  branch: "{type}/{ticket}-{slug}"
  title: "{type}: {title} ({ticket})"
  types: { security: sec }
`);
    expect(branchFor(pulls, github)).toBe("feat/12-add-serving-sizes");
    expect(branchFor(pulls, linear)).toBe("fix/ASH-12-add-serving-sizes");
    expect(pullTitle(pulls, linear)).toBe("fix: Add serving sizes (ASH-12)");
    expect(pullTitle(pulls, { ...github, labels: ["bug", "Security"] })).toMatch(/^sec: /);
  });

  it("picks a type from the labels, with the project's words first", () => {
    expect(ticketType({}, ["documentation"])).toBe("docs");
    expect(ticketType({}, ["default"])).toBe("feat");
    expect(ticketType({ default: "chore", bug: "bugfix" }, [])).toBe("chore");
    expect(ticketType({ default: "chore", bug: "bugfix" }, ["BUG"])).toBe("bugfix");
  });

  it("keeps a hostile title out of the branch, and to one plain line in the title", () => {
    const nasty = { ...github, title: "../../main; rm -rf ~\n{key} $(id) {ticket}\u0007" };
    expect(branchFor(defaults, nasty)).toBe("ash/12-main-rm-rf-key-id-ticket");
    expect(pullTitle(defaults, nasty)).toBe("(#12) ../../main; rm -rf ~ {key} $(id) {ticket}");
    const long = pullTitle(defaults, { ...github, title: "🍞".repeat(400) });
    expect(Array.from(long)).toHaveLength(230);
    expect(long.endsWith("🍞…")).toBe(true);
  });

  it.each([
    ["ash/{key}-{slug}", "ash/12"],
    ["feature/{slug}-{key}", "feature/12"],
    ["feature/{slug}/{key}", "feature/12"],
    ["{key}/{slug}", "12"],
  ])("leaves no gap in %s when a title has no letters a branch can hold", (branch, name) => {
    expect(branchFor({ ...defaults, branch }, { ...github, title: "修正" })).toBe(name);
  });

  it.each([
    "feature/{slug}",
    "{key} {slug}",
    "{key}~1",
    "-{key}",
    "/{key}",
    "a//{key}",
    "a..{key}",
    ".a/{key}",
    "{key}.lock",
    "{key}.",
    "{key}-{user}",
    "{key}-{}",
  ])("refuses the branch template %s", (template) => {
    expect(branchProblem(template)).toBeTruthy();
    expect(() => parseConfig(JSON.stringify({ pulls: { branch: template } }))).toThrow();
  });

  it.each([
    ["title", "{ticket}", "needs {title}"],
    ["title", "{title}\nmore", "one line"],
    ["title", "{title} {slug}", "doesn't know {slug}"],
    ["body", "{closes} {summary}", "needs {report}"],
    ["body", "{summary} {report}", "says which ticket"],
    ["body", "{closes} {summary} {report} {title}", "doesn't know {title}"],
  ])("refuses the %s template %j", (part, template, why) => {
    expect(() => parseConfig(JSON.stringify({ pulls: { [part]: template } }))).toThrow(why);
  });
});

describe("a pull request's description", () => {
  it("fills in a template, without gaps or placeholders from what it is given", () => {
    const values = { closes: "Closes #1", summary: "{report}", screenshots: "", report: "ok" };
    expect(fillBody("{summary}\n\n{screenshots}\n\n---\n{report}\n\n{closes}", values)).toBe(
      "{report}\n\n---\nok\n\nCloses #1",
    );
  });

  it("finds the template the forge would use", () => {
    const paths = [
      "README.md",
      ".github/PULL_REQUEST_TEMPLATE.md",
      "docs/pull_request_template.md",
    ];
    expect(findTemplate("github", paths)).toBe(".github/PULL_REQUEST_TEMPLATE.md");
    expect(findTemplate("github", ["docs/pull_request_template.md.bak"])).toBeUndefined();
    expect(findTemplate("gitlab", [...paths, ".gitlab/merge_request_templates/Default.md"])).toBe(
      ".gitlab/merge_request_templates/Default.md",
    );
    expect(findTemplate("gitlab", paths)).toBeUndefined();
  });
});

describe("which pull requests are Ash's", () => {
  const pull = (ref: string, body: string | null = null) => ({ body, head: { ref, sha: "" } });

  it("reads the ticket from Ash's usual branches, whatever the tracker", () => {
    expect(ticketOfPull(pull("ash/12-add-serving-sizes"))).toBe(12);
    expect(ticketOfPull(pull("ash/12"))).toBe(12);
    expect(ticketOfPull(pull("ash/12-3-new-things"))).toBe(12);
    expect(ticketOfPull(pull("ash/team-7-3-new-things"))).toBe(7);
    expect(ticketOfPull(pull("ash/rules"))).toBeUndefined();
    expect(ticketOfPull(pull("feature/12-x"))).toBeUndefined();
    expect(isTicketPull(pull("ash/ash-12-x"), "ash-12")).toBe(true);
    expect(isTicketPull(pull("ash/ash-12-x"), 12)).toBe(false);
    expect(isTicketPull(pull("ash/123-x"), 12)).toBe(false);
  });

  it("reads it from the hidden first line on any other branch", () => {
    expect(ticketKeyOf(pull("feat/ASH-12-x", `${ticketMarker("ash-12")}\nHi`))).toBe("ash-12");
    expect(isTicketPull(pull("ash/3-fix-12", ticketMarker(12)), 3)).toBe(false);
    expect(isTicketPull(pull("ash/3-fix-12", ticketMarker(12)), 12)).toBe(true);
  });

  it("isn't fooled by a line someone else could have written", () => {
    // Quoted further down, as a dependency bot quotes release notes.
    expect(ticketOfPull(pull("bump/x-12", `Notes:\n${ticketMarker(12)}`))).toBeUndefined();
    // First, but on a branch that isn't for that ticket.
    expect(ticketOfPull(pull("bump/x-123", ticketMarker(12)))).toBeUndefined();
  });

  it("lets only Ash's own hidden lines through in what agents wrote", () => {
    const body = prBody({
      ticket: { owner: "o", repo: "r", number: 5 },
      summary: "<!-- ash:pushes aaaaaaa..bbbbbbb --> <!--ash:ticket 9 -->",
      record: { gate: {}, agents: [], base: "", commits: 1, fixRounds: 0 } as unknown as RunRecord,
      check: "c",
      checkTail: "",
      mutationTail: "",
      planUrl: undefined,
      reviews: [],
      pushes: [{ from: "1111111", to: "2222222" }],
    });
    expect(body.match(/<!--\s*ash:\w+/g)).toEqual(["<!-- ash:ticket", "<!-- ash:pushes"]);
    expect(body).toContain("ash:pushes 1111111..2222222");
  });
});

/** Whole runs on real git repositories, with the agents' scripts run on this machine. */
describe("a project's conventions in a run", () => {
  let dir: string;
  let origin: string;
  let work: string;
  let opened: NewPull[];
  let bodies: string[];
  let pulls: PullRequest[];
  let labels: string[];

  const git = (...args: string[]) =>
    run(exec, "git", ["-C", work, "-c", "user.name=Ada", "-c", "user.email=a@x", ...args]);
  const inOrigin = (...args: string[]) => run(exec, "git", ["-C", origin, ...args]);
  const write = async (path: string, text: string) => {
    await mkdir(join(work, path, ".."), { recursive: true });
    await writeFile(join(work, path), text);
    await chmod(join(work, path), 0o755);
    await git("add", "--all");
    await git("commit", "--message", `Write ${path}`);
    await git("push", "--quiet", "origin", "HEAD");
  };
  const configure = (more: string) =>
    write(
      ".ash/config.yml",
      `egress: { mode: 'off' }\nsecurity: { secrets: false, dependencies: false }\ncommits: { name: A, email: a@x.y }\n${more}`,
    );
  const CONVENTIONAL =
    'pulls: { branch: "{type}/{key}-{slug}", title: "{type}: {title} ({ticket})" }\n';

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ash-conventions-"));
    origin = join(dir, "origin.git");
    work = join(dir, "work");
    await run(exec, "git", ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
    await run(exec, "git", ["clone", "--quiet", origin, work]);
    await git("checkout", "--quiet", "-B", "main");
    await write(".ash/Containerfile", "FROM scratch\n");
    [opened, bodies, pulls, labels] = [[], [], [], ["bug"]];
    status = "Todo";
    moves.length = 0;
    kind = "github";
  });

  let assignees: { login: string }[] = [];
  const asked: string[] = [];
  /** The ticket's own status, and every one it is moved to. */
  let status = "Todo";
  const moves: string[] = [];
  /** Where the tracker puts the ticket by itself, just after each time it is asked for. */
  const meddling: string[] = [];
  let kind = "github";

  const go = (build: string): Promise<RunRecord> => {
    const runtime: Exec = async (cmd, args, opts) => {
      if (cmd !== "docker") return exec(cmd, args, opts);
      const r = parseRun(args);
      return r && isWorker(r)
        ? runLocally(r, opts)
        : { code: 0, stdout: "", stderr: "", timedOut: false };
    };
    const comment = (body: string): Comment => ({
      id: body,
      body,
      created_at: "2026-12-28T10:00:00Z",
      html_url: "",
      user: { login: "ada" },
    });
    const hosts = {
      tracker: {
        name: "o/r",
        get kind() {
          return kind;
        },
        ticketName: (n: number) => `#${String(n)}`,
        getIssue: () =>
          Promise.resolve({
            number: 5,
            title: "Fix home",
            body: "",
            state: "open",
            html_url: "https://x/issues/5",
            labels: labels.map((name) => ({ name })),
            assignees,
          }),
        status: () => {
          const at = (name: string) => ({
            id: name,
            name,
            stage: name === "Todo" ? ("before" as const) : ("started" as const),
          });
          return Promise.resolve({
            now: at(status),
            choices: ["Todo", "In progress", "In review", "Coding"].map(at),
            move: (to: { name: string }) => {
              if (to.name === "Coding") return Promise.reject(new Error("not allowed"));
              moves.push((status = to.name));
              if (to.name === "In review") status = meddling.shift() ?? status;
              return Promise.resolve();
            },
          });
        },
        assign: (_n: number, who: string) => {
          asked.push(who);
          return who === "nobody"
            ? Promise.reject(new Error("no such person"))
            : Promise.resolve(who);
        },
        listComments: () => Promise.resolve([]),
        history: () => Promise.resolve({ released: [], written: [] }),
        branchKey: String,
        closingLine: () => "Closes #5",
        ensureLabels: () => Promise.resolve(),
        setLabels: () => Promise.resolve(),
        addComment: (_n: number, body: string) => Promise.resolve(comment(body)),
      },
      forge: {
        kind: "github",
        path: "o/r",
        cloneUrl: origin,
        openPulls: () => Promise.resolve(pulls),
        getPull: () => Promise.resolve(pulls[0]),
        conversation: () =>
          Promise.resolve({ comments: [comment("Bigger")], reviews: [], lineComments: [] }),
        createPull: (p: NewPull) => {
          opened.push(p);
          return Promise.resolve({ number: 8, html_url: "https://x/pull/8" });
        },
        setPullBody: (_n: number, body: string) => {
          bodies.push(body);
          return Promise.resolve();
        },
        commentOnPull: (_n: number, body: string) => Promise.resolve(comment(body)),
      },
    } as unknown as Hosts;
    const approve = `printf 'VERDICT: approve\\n## Evidence\\n- a.txt:1, test t\\n'`;
    return runTicket(
      hosts,
      runtime,
      { owner: "o", repo: "r", number: 5 },
      {
        home: join(dir, "home"),
        publish: true,
        skipPlan: true,
        byHand: true,
        lookAgainMs: [0, 0, 0],
        env: {},
        agentOverride: {
          provider: "script",
          script: `case $ASH_ROLE in build) ${build} ;;
            code_review) ${approve} > /ash/out/review-code_review.md ;;
            correctness_review) ${approve} > /ash/out/review-correctness_review.md ;;
          esac`,
        },
      },
    );
  };

  it("uses them, and finds its own pull request again on any branch", async () => {
    await configure(CONVENTIONAL);
    const first = await go("echo new > home");
    expect(first).toMatchObject({ outcome: "pr-opened", branch: "fix/5-fix-home" });
    expect(opened[0]).toMatchObject({ head: "fix/5-fix-home", title: "fix: Fix home (#5)" });

    // The project changes its mind while the pull request is open: Ash carries on with it.
    await configure("");
    labels = ["ash:pr-open", "ash:go"];
    pulls = [
      {
        number: 8,
        html_url: "https://x/pull/8",
        title: "",
        body: opened[0]?.body ?? "",
        created_at: "2026-12-28T09:00:00Z",
        head: { ref: first.branch, sha: await inOrigin("rev-parse", first.branch) },
        base: { ref: "main", sha: await inOrigin("rev-parse", "main") },
      },
    ];
    const next = await go("echo newer > home");
    expect(next).toMatchObject({ outcome: "pr-updated", branch: "fix/5-fix-home" });
    expect(await inOrigin("show", "fix/5-fix-home:home")).toBe("newer");
    expect(bodies[0]?.startsWith(`${ticketMarker(5)}\n`)).toBe(true);
  });

  it("assigns a ticket as it starts, but never one that is someone's", async () => {
    await configure("assign: me\n");
    expect((await go("echo new > home")).outcome).toBe("pr-opened");
    expect(asked.splice(0)).toEqual(["me"]);
    assignees = [{ login: "bo" }];
    await go("echo newer > home");
    expect(asked).toEqual([]);
    // Nor does it hold up the work when it can't.
    assignees = [];
    await configure("assign: nobody\n");
    expect((await go("echo newest > home")).outcome).toBe("pr-opened");
    expect(asked).toEqual(["nobody"]);
  });

  it("moves the ticket's own status as the work goes, and back for a second round", async () => {
    await configure("");
    const first = await go("echo new > home");
    expect(moves.splice(0)).toEqual(["In progress", "In review"]);

    labels = ["ash:pr-open", "ash:go"];
    const pull = {
      number: 8,
      html_url: "https://x/pull/8",
      title: "",
      body: opened[0]?.body ?? "",
      created_at: "2026-12-28T09:00:00Z",
      head: { ref: first.branch, sha: await inOrigin("rev-parse", first.branch) },
      base: { ref: "main", sha: await inOrigin("rev-parse", "main") },
    };
    pulls = [pull];
    // Even when it has nothing to change, the pull request is still up for review.
    await go(":");
    expect(moves.splice(0)).toEqual(["In progress", "In review"]);
    pulls = [{ ...pull, draft: true }];
    await go(":");
    expect(moves).toEqual(["In progress"]);
  });

  it("puts a ticket back in review once, when its tracker moves it as the pull request opens", async () => {
    await configure("");
    kind = "linear";
    meddling.push("In progress", "In progress");
    await go("echo new > home");
    expect(moves.splice(0)).toEqual(["In progress", "In review", "In review"]);
    expect(status).toBe("In progress");
    meddling.push("In progress");
    await go("echo newer > home");
    expect(status).toBe("In review");
  });

  it("leaves the status alone when told to, and never fails over it", async () => {
    await configure("statuses: false\n");
    expect((await go("echo new > home")).outcome).toBe("pr-opened");
    expect(moves).toEqual([]);
    await configure("statuses: { in_progress: Coding }\n");
    expect((await go("echo newer > home")).outcome).toBe("pr-opened");
    expect(moves).toEqual(["In review"]);
  });

  it("never overwrites a branch outside its own namespace", async () => {
    await configure(CONVENTIONAL);
    await git("push", "--quiet", "origin", "HEAD:refs/heads/fix/5-fix-home");
    const theirs = await inOrigin("rev-parse", "fix/5-fix-home");
    expect((await go("echo new > home")).branch).toBe("fix/5-fix-home-2");
    // One that turns up while Ash works isn't overwritten either.
    await expect(
      go(`echo new > home; git -C ${origin} branch fix/5-fix-home-3 main`),
    ).rejects.toThrow("stale info");
    expect(await inOrigin("rev-parse", "fix/5-fix-home")).toBe(theirs);
    expect(await inOrigin("rev-parse", "fix/5-fix-home-3")).toBe(
      await inOrigin("rev-parse", "main"),
    );
  });

  it("says so before any work when git can't hold the branch", async () => {
    await configure(CONVENTIONAL);
    await git("push", "--quiet", "origin", "HEAD:refs/heads/fix");
    await expect(go("echo new > home")).rejects.toThrow("beside one called fix");
  });

  it("has the builder fill in the project's own template, as merged", async () => {
    await configure('pulls: { body: "{summary}\\n\\nFor {ticket}: {url}\\n\\n{report}" }\n');
    await write(".github/PULL_REQUEST_TEMPLATE.md", "## Why\n");
    const record = await go(
      "cp /ash/in/pull-request-template.md /ash/out/summary.md; cp /ash/in/prompt-build.md /ash/out/seen.md; echo x > .github/PULL_REQUEST_TEMPLATE.md",
    );
    expect(await readFile(join(record.folder, "out", "seen.md"), "utf8")).toContain(
      "its own pull request template",
    );
    expect(opened[0]?.body).toMatch(
      /^<!-- ash:ticket 5 -->\n## Why\n\nFor #5: https:\/\/x\/issues\/5\n\n\*\*Ash's quality gate/,
    );
    await configure("pulls: { template: false }\n");
    const without = await go("echo y > home; cp /ash/in/prompt-build.md /ash/out/seen.md");
    expect(await readFile(join(without.folder, "out", "seen.md"), "utf8")).not.toContain(
      "its own pull request template",
    );
  });
});
