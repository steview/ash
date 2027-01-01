import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { Comment, Conversation, Hosts, NewPull, PullRequest } from "../src/hosts/types.js";
import {
  finishRules,
  parsePushes,
  parseRules,
  peoplesRanges,
  peopleSaid,
  pushesMarker,
  rulesChange,
  rulesPullBody,
} from "../src/learn/rules.js";
import type { TicketHistory } from "../src/hosts/trust.js";
import { MARKERS, parseReview } from "../src/run/phase.js";
import { fakeScanner } from "./fake-scanners.js";
import { learnFromPull, runTicket, unbacked, verdictWords } from "../src/run/run.js";
import { exec, run, type Exec } from "../src/util/exec.js";
import { isWorker, parseRun, runLocally } from "./fake-container.js";

const comment = (body: string, login = "steven", created_at = "2026-12-28T10:00:00Z"): Comment => ({
  id: body,
  body,
  created_at,
  html_url: "",
  user: { login },
});
const silence: Conversation = { comments: [], reviews: [], lineComments: [] };

describe("what people pushed themselves", () => {
  const [a, b, c, d] = ["aaaaaaa", "bbbbbbb", "ccccccc", "ddddddd"];

  it("is what the branch gained between Ash's pushes and after the last", () => {
    const body = `Summary\n${pushesMarker([
      { from: a, to: b },
      { from: c, to: d },
    ])}`;
    const pushes = parsePushes(body);
    expect(pushes).toEqual([
      { from: a, to: b },
      { from: c, to: d },
    ]);
    expect(peoplesRanges(pushes, d)).toEqual([{ from: b, to: c }]);
    expect(peoplesRanges(pushes, "eeeeeee")).toEqual([
      { from: b, to: c },
      { from: d, to: "eeeeeee" },
    ]);
  });

  it("is unknown for a pull request opened before Ash kept track", () => {
    expect(parsePushes("No marker")).toEqual([]);
    expect(parsePushes(null)).toEqual([]);
    expect(peoplesRanges([], a)).toEqual([]);
  });
});

describe("what people said", () => {
  it("leaves out Ash and apps, and keeps the ticket's comments from while it was open", () => {
    const text = peopleSaid(
      {
        ...silence,
        comments: [
          comment("Page this list"),
          comment("Coverage is 91%", "coverage[bot]"),
          comment(`${MARKERS.prReply}\nPaged it.`),
        ],
      },
      [
        comment("Before it opened", "steven", "2026-12-27T00:00:00Z"),
        comment("Closing: wrong approach"),
      ],
      "2026-12-28T00:00:00Z",
    );
    expect(text).toContain("Page this list");
    expect(text).toContain("Closing: wrong approach");
    expect(text).toContain("Ash's last reply, for context\n\nPaged it.");
    expect(text).not.toContain("91%");
    expect(text).not.toContain("Before it opened");
  });

  it("is empty when only Ash and apps spoke", () => {
    const comments = [comment(`${MARKERS.prReply}\nDone`), comment("Preview ready", "host[bot]")];
    expect(peopleSaid({ ...silence, comments }, [], "")).toBe("");
  });
});

describe("the rules file", () => {
  it("reads one rule from each bullet, joining the lines that carry it on", () => {
    expect(parseRules("# Rules\n\nIntro\n\n- One\n  carried on\n* Two\n\nAfter\n- Three")).toEqual([
      "One carried on",
      "Two",
      "Three",
    ]);
  });

  it("gets a heading the first time and a link on each new rule only", () => {
    const first = finishRules("", "- Page every list.\n", "[#7](u7)");
    expect(first).toMatch(/^# Project rules\n/);
    expect(first).toContain("- Page every list. ([#7](u7))\n");
    const second = finishRules(first, `${first}- Reuse helpers\n  for dates.\n`, "[#9](u9)");
    expect(second).toContain("- Page every list. ([#7](u7))\n");
    expect(second).toContain("- Reuse helpers\n  for dates. ([#9](u9))\n");
    expect(second.match(/# Project rules/g)).toHaveLength(1);
  });

  it("shows the owner what a proposal adds and what it replaces", () => {
    const change = rulesChange("- Old\n- Kept\n", "- Kept\n- New\n");
    expect(change).toEqual({ added: ["New"], removed: ["Old"] });
    const body = rulesPullBody(change);
    expect(body).toContain("### New rules\n\n- New\n");
    expect(body).toContain("replaces or removes\n\n- Old\n");
    expect(rulesPullBody({ added: ["New"], removed: [] })).not.toContain("replaces or removes");
  });
});

describe("reviews of a project with rules", () => {
  const evidence = "VERDICT: approve\n## Evidence\n- src/a:1, test b\n";

  it("must say how the change stands against the rules", () => {
    const without = parseReview("code_review", evidence, true);
    expect(without.rulesChecked).toBe(false);
    expect(unbacked(without)).toContain("## Rules");
    expect(verdictWords(without)).toBe("approved, without checking the project's rules");
    const empty = parseReview("code_review", `${evidence}## Rules\n\n`, true);
    expect(empty.rulesChecked).toBe(false);
    const checked = parseReview("code_review", `${evidence}## Rules\nNone applies.\n`, true);
    expect(unbacked(checked)).toBe("");
  });

  it("need no such section when the project has none", () => {
    expect(unbacked(parseReview("code_review", evidence))).toBe("");
  });
});

/**
 * Runs learning for real against a local repository. Git is real; a
 * container is the agent's shell command, run here with its folders swapped in.
 */
describe("learning from a finished pull request", () => {
  let dir: string;
  let origin: string;
  let work: string;
  let pull: PullRequest;
  let conversation: Conversation;
  let open: PullRequest[];
  let opened: NewPull[];
  let notes: string[];
  let asked: string[];
  let bodies: string[];
  let agentRuns: number;
  let history: TicketHistory;

  const git = (...args: string[]) =>
    run(exec, "git", ["-C", work, "-c", "user.name=Steven", "-c", "user.email=s@x", ...args]);
  const write = async (path: string, text: string) => {
    await mkdir(join(work, path, ".."), { recursive: true });
    await writeFile(join(work, path), text);
    await git("add", "--all");
    await git("commit", "--message", `Write ${path}`);
    return git("rev-parse", "HEAD");
  };
  const show = (ref: string) => run(exec, "git", ["-C", origin, "show", `${ref}:.ash/rules.md`]);

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ash-learn-"));
    origin = join(dir, "origin.git");
    work = join(dir, "work");
    await run(exec, "git", ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
    await run(exec, "git", ["clone", "--quiet", origin, work]);
    await git("checkout", "--quiet", "-B", "main");
    await write(".ash/config.yml", "egress: { mode: 'off' }\n");
    const base = await write(".ash/Containerfile", "FROM scratch\n");
    await git("checkout", "--quiet", "-b", "ash/5-list-items");
    const built = await write("list.txt", "all items\n");
    await git("push", "--quiet", "origin", "main", "ash/5-list-items");
    pull = {
      number: 7,
      html_url: "https://x/pull/7",
      title: "(#5) List items",
      body: `Done\n${pushesMarker([{ from: base, to: built }])}`,
      created_at: "2026-12-28T09:00:00Z",
      closed_at: "2026-12-28T11:00:00Z",
      merged_at: null,
      head: { ref: "ash/5-list-items", sha: built },
      base: { ref: "main", sha: base },
    };
    conversation = silence;
    open = [];
    opened = [];
    notes = [];
    asked = [];
    bodies = [];
    agentRuns = 0;
    const owner = { at: "2026-12-28T08:00:00Z", by: "steven", canWrite: true };
    history = { released: [owner], written: [owner] };
  });

  const setUp = () => {
    const fakeRuntime: Exec = async (cmd, args, opts) => {
      if (cmd !== "docker") return exec(cmd, args, opts);
      const ok = { code: 0, stdout: "", stderr: "", timedOut: false };
      const name = args[args.indexOf("--name") + 1] ?? "";
      const scan = await fakeScanner(args);
      if (scan) return scan;
      const r = parseRun(args);
      if (!r || !isWorker(r)) return ok;
      if (r.command[0] !== "git") agentRuns += 1;
      return runLocally(r, opts, { ROLE: name.split("-worker-")[1] ?? "" });
    };
    const hosts = {
      tracker: {
        name: "o/r",
        ticketName: (n: number) => `#${String(n)}`,
        getIssue: () =>
          Promise.resolve({
            number: 5,
            title: "List items",
            body: "As asked",
            state: "open",
            labels: [],
          }),
        listComments: () => Promise.resolve([]),
        history: () => Promise.resolve(history),
        branchKey: String,
        closingLine: () => "Closes #5",
        ensureLabels: () => Promise.resolve(),
        setLabels: () => Promise.resolve(),
        addComment: (_n: number, body: string) => {
          asked.push(body);
          return Promise.resolve(comment(body));
        },
      },
      forge: {
        kind: "github",
        path: "o/r",
        cloneUrl: origin,
        getPull: () => Promise.resolve(pull),
        openPulls: () => Promise.resolve(open),
        conversation: () => Promise.resolve(conversation),
        createPull: (p: NewPull) => {
          opened.push(p);
          return Promise.resolve({ ...pull, number: 8, html_url: "https://x/pull/8" });
        },
        setPullBody: (_n: number, body: string) => {
          bodies.push(body);
          return Promise.resolve();
        },
        commentOnPull: (_n: number, body: string) => {
          notes.push(body);
          return Promise.resolve(comment(body));
        },
      },
    } as unknown as Hosts;
    return { hosts, fakeRuntime };
  };
  const options = (script: string, env: NodeJS.ProcessEnv = {}) => ({
    home: join(dir, "home"),
    publish: true,
    agentOverride: { provider: "script" as const, script },
    env,
  });
  const learn = (script: string, env?: NodeJS.ProcessEnv) => {
    const { hosts, fakeRuntime } = setUp();
    return learnFromPull(hosts, fakeRuntime, { owner: "o", repo: "r" }, 7, options(script, env));
  };
  const PAGE = `printf -- '- Page every list.\\n' > /ash/out/rules.md; echo 'Steven asked for pages.' > /ash/out/why.md`;

  it("proposes a rule from what a person said, and says why", async () => {
    conversation = { ...silence, comments: [comment("This must be paged")] };
    const record = await learn(
      `grep -q 'must be paged' /ash/in/said.md && grep -q 'all items' /ash/in/change.diff && grep -q 'closed without' $ASH_PROMPT && ${PAGE}`,
    );
    expect(record).toMatchObject({
      phase: "learn",
      outcome: "rules-proposed",
      pullRequest: "https://x/pull/8",
    });
    expect(opened).toMatchObject([{ head: "ash/rules", base: "main", draft: false }]);
    expect(opened[0]?.body).toContain("- Page every list. ([#7](https://x/pull/7))");
    expect(notes[0]).toContain("Steven asked for pages.");
    expect(await show("ash/rules")).toContain("- Page every list. ([#7](https://x/pull/7))");
    // Only the rules file changes.
    const files = ["-C", origin, "diff", "--name-only", "main", "ash/rules"];
    expect(await run(exec, "git", files)).toBe(".ash/rules.md");
  });

  it("commits as whoever the project or the machine names", async () => {
    conversation = { ...silence, comments: [comment("This must be paged")] };
    await git("checkout", "--quiet", "main");
    await write(
      ".ash/config.yml",
      "egress: { mode: 'off' }\ncommits: { name: Ada, email: ada@example.com }\n",
    );
    await git("push", "--quiet", "origin", "main");
    const who = () =>
      run(exec, "git", ["-C", origin, "log", "-1", "--format=%an <%ae> %cn <%ce>", "ash/rules"]);
    await learn(PAGE);
    expect(await who()).toBe("Ada <ada@example.com> Ada <ada@example.com>");
    await learn(PAGE, { ASH_COMMIT_EMAIL: "bo@example.com" });
    expect(await who()).toBe("Ada <bo@example.com> Ada <bo@example.com>");
  });

  it("learns from commits a person pushed without a word", async () => {
    const head = await write("list.txt", "one page\n");
    await git("push", "--quiet", "origin", "ash/5-list-items");
    pull = { ...pull, head: { ...pull.head, sha: head } };
    const record = await learn(
      `grep -q '^+one page' /ash/in/pushed.md && grep -q 'Steven pushed' /ash/in/pushed.md && ! grep -q '^+all items' /ash/in/pushed.md && ${PAGE}`,
    );
    expect(record.outcome).toBe("rules-proposed");
  });

  it("learns from commits whose branch is already deleted", async () => {
    const head = await write("list.txt", "one page\n");
    await git("push", "--quiet", "origin", "ash/5-list-items");
    await run(exec, "git", ["-C", origin, "branch", "-D", "ash/5-list-items"]);
    await run(exec, "git", ["-C", origin, "config", "uploadpack.allowAnySHA1InWant", "true"]);
    // A plain path copies every object, and a code host only sends what is asked for.
    origin = `file://${origin}`;
    pull = { ...pull, head: { ...pull.head, sha: head } };
    const record = await learn(`grep -q '^+one page' /ash/in/pushed.md && ${PAGE}`);
    expect(record.outcome).toBe("rules-proposed");
  });

  it("starts no agent when nobody said or pushed anything", async () => {
    expect((await learn(PAGE)).outcome).toBe("nothing-learnt");
    expect(agentRuns).toBe(0);
  });

  it("starts no agent when the project turns learning off", async () => {
    conversation = { ...silence, comments: [comment("This must be paged")] };
    await git("checkout", "--quiet", "main");
    await write(".ash/config.yml", "learn: false\n");
    await git("push", "--quiet", "origin", "main");
    expect((await learn(PAGE)).outcome).toBe("nothing-learnt");
    expect(agentRuns).toBe(0);
  });

  it("proposes nothing when the agent finds nothing, or only drops rules", async () => {
    conversation = { ...silence, comments: [comment("Lovely, thanks")] };
    expect((await learn("true")).outcome).toBe("nothing-learnt");
    await git("checkout", "--quiet", "main");
    await write(".ash/rules.md", "- One\n- Two\n");
    await git("push", "--quiet", "origin", "main");
    expect((await learn("echo '- One' > /ash/out/rules.md")).outcome).toBe("nothing-learnt");
    expect(agentRuns).toBe(2);
    expect(opened).toEqual([]);
  });

  it("adds to the open proposal, keeping what its owner edited there", async () => {
    conversation = { ...silence, comments: [comment("This must be paged")] };
    await git("checkout", "--quiet", "-b", "ash/rules", "main");
    const sha = await write(".ash/rules.md", "- Edited by its owner\n");
    await git("push", "--quiet", "origin", "ash/rules");
    open = [{ ...pull, number: 6, html_url: "https://x/pull/6", head: { ref: "ash/rules", sha } }];
    const record = await learn(
      "cat /ash/in/rules.md > /ash/out/rules.md; echo '- Page every list.' >> /ash/out/rules.md",
    );
    expect(record.pullRequest).toBe("https://x/pull/6");
    expect(opened).toEqual([]);
    expect(bodies[0]).toContain("- Edited by its owner\n- Page every list.");
    expect(parseRules(await show("ash/rules"))).toEqual([
      "Edited by its owner",
      "Page every list. ([#7](https://x/pull/7))",
    ]);
  });

  it("refuses a pull request that is open or isn't Ash's", async () => {
    pull = { ...pull, closed_at: null };
    await expect(learn(PAGE)).rejects.toThrow(/still open/);
    pull = { ...pull, head: { ...pull.head, ref: "feature/x" } };
    await expect(learn(PAGE)).rejects.toThrow(/didn't open/);
    pull = { ...pull, closed_at: "2026-12-28T11:00:00Z", fork: true };
    pull = { ...pull, head: { ...pull.head, ref: "ash/5-list-items" } };
    await expect(learn(PAGE)).rejects.toThrow(/from a fork/);
  });

  describe("from a ticket that changed after it was released", () => {
    beforeEach(() => {
      history.written = [{ at: "2026-12-28T09:30:00Z", by: "visitor", canWrite: false }];
    });

    it("learns without the ticket's text", async () => {
      conversation = { ...silence, comments: [comment("This must be paged")] };
      const record = await learn(
        `! grep -q 'As asked' /ash/in/ticket.md && ! grep -q 'List items' /ash/in/ticket.md && ${PAGE}`,
      );
      expect(record.outcome).toBe("rules-proposed");
    });

    it("doesn't start work unless a person runs it by hand", async () => {
      const { hosts, fakeRuntime } = setUp();
      const ref = { owner: "o", repo: "r", number: 5 };
      const opts = { ...options("grep -q 'As asked' /ash/in/ticket.md"), skipPlan: true };
      expect((await runTicket(hosts, fakeRuntime, ref, opts)).outcome).toBe("waiting");
      expect(agentRuns).toBe(0);
      const byHand = await runTicket(hosts, fakeRuntime, ref, {
        ...opts,
        byHand: true,
        publish: false,
      });
      expect(byHand.agents[0]).toMatchObject({ role: "build", exit: 0 });
    });
  });

  it("has the next ticket's builder and reviewers follow the rules", async () => {
    await git("checkout", "--quiet", "main");
    await write(".ash/rules.md", "- Page every list.\n");
    await git("push", "--quiet", "origin", "main");
    // The builder also tries to change the rules it will be judged by.
    const build = `cd /workspace && echo two > two.txt && echo '- No rules.' > .ash/rules.md`;
    const approve = `printf 'VERDICT: approve\n## Evidence\n- two.txt:1, test t\n'`;
    const { hosts, fakeRuntime } = setUp();
    // The ticket is part of an epic, whose shared design they all read too.
    hosts.tracker.parentIssue = () =>
      Promise.resolve({
        number: 2,
        title: "Lists",
        body: "Pages have 20 items",
        state: "open",
        html_url: "",
        labels: [],
      });
    const ref = { owner: "o", repo: "r", number: 5 };
    const record = await runTicket(hosts, fakeRuntime, ref, {
      ...options(`grep -q 'Pages have 20 items' /ash/in/epic.md || exit 7
        grep -q 'Show your evidence' $ASH_PROMPT || grep -q 'ash/in/epic.md' $ASH_PROMPT || exit 6
        grep -q 'Page every list' /ash/in/rules.md || exit 9
        grep -q 'ash/in/rules.md' $ASH_PROMPT || exit 8
        case $ROLE in
          build) ${build} ;;
          code-review) ${approve} > /ash/out/review-code_review.md
            if grep -q 'Show your evidence' $ASH_PROMPT; then
              printf '## Rules\nNone applies.\n' >> /ash/out/review-code_review.md; fi ;;
          *) ${approve} > /ash/out/review-correctness_review.md ;;
        esac`),
      skipPlan: true,
    });
    expect(record.agents.map((a) => [a.role, a.exit])).toEqual([
      ["build", 0],
      ["code_review", 0],
      ["code_review", 0],
      ["correctness_review", 0],
      ["correctness_review", 0],
    ]);
    const body = opened[0]?.body ?? "";
    expect(body).toContain("| Code quality review | approved, with evidence |");
    expect(body).toContain("**but without checking the project's rules**");
    expect(parsePushes(body)).toEqual([
      { from: record.base, to: await run(exec, "git", ["-C", origin, "rev-parse", record.branch]) },
    ]);
  });

  it.each([
    ["before changing anything", "true", "passed", 1],
    ["after a commit nobody checked", "echo half > half.txt", "did not run", 2],
  ])(
    "opens a draft with the work when a fix round stops %s",
    async (_when, fix, check, commits) => {
      await git("checkout", "--quiet", "main");
      await write(".ash/check", "true\n");
      await run(exec, "chmod", ["+x", join(work, ".ash/check")]);
      await git("push", "--quiet", "origin", "main");
      const { hosts, fakeRuntime } = setUp();
      const record = await runTicket(
        hosts,
        fakeRuntime,
        { owner: "o", repo: "r", number: 5 },
        {
          ...options(`case $ROLE in
          build) cd /workspace && echo two > two.txt ;;
          fix) cd /workspace && ${fix}; echo 'Access: a command was blocked' > /ash/out/stop.md ;;
          code-review) echo 'VERDICT: changes' > /ash/out/review-code_review.md ;;
          *) echo 'VERDICT: changes' > /ash/out/review-correctness_review.md ;;
        esac`),
          skipPlan: true,
        },
      );
      expect(record).toMatchObject({
        outcome: "draft-pr-opened",
        pullRequest: "https://x/pull/8",
        commits,
        stop: { kind: "Access" },
      });
      expect(opened).toMatchObject([{ draft: true }]);
      const body = opened[0]?.body ?? "";
      expect(body).toContain("Ash stopped part way through its fixes");
      expect(body).toContain(`on this branch | ${check} |`);
      expect(body.includes("from before Ash's last commits")).toBe(commits === 2);
      expect(asked).toHaveLength(1);
      expect(asked[0]).toContain("a command was blocked");
      expect(asked[0]).toContain("draft pull request https://x/pull/8");
      const files = ["-C", origin, "diff", "--name-only", "main", record.branch];
      expect(await run(exec, "git", files)).toBe(commits === 2 ? "half.txt\ntwo.txt" : "two.txt");
    },
  );

  it.each([
    ["keeps the agent's credit unless told otherwise", undefined, true],
    ["leaves the agent's credit out when asked to", "false", false],
  ])("%s", async (_what, setting, kept) => {
    const { hosts, fakeRuntime } = setUp();
    const message = `List them\n\nCo-authored-by: Bo <bo@example.com>\nCo-Authored-By: Claude Opus <noreply@anthropic.com>`;
    const approve = `printf 'VERDICT: approve\n## Evidence\n- two.txt:1, test t\n'`;
    const record = await runTicket(
      hosts,
      fakeRuntime,
      { owner: "o", repo: "r", number: 5 },
      {
        ...options(
          `case $ROLE in
            build) cd /workspace && echo two > two.txt && git add . && git commit -qm '${message}' && echo left > left.txt ;;
            code-review) ${approve} > /ash/out/review-code_review.md ;;
            *) ${approve} > /ash/out/review-correctness_review.md ;;
          esac`,
          setting ? { ASH_COMMIT_CREDIT_AGENT: setting } : {},
        ),
        skipPlan: true,
      },
    );
    expect(record.commits).toBe(2);
    const log = await run(exec, "git", [
      "-C",
      origin,
      "log",
      "--format=%B",
      `main..${record.branch}`,
    ]);
    expect(log.includes("noreply@anthropic.com")).toBe(kept);
    expect(log).toContain("List them\n\nCo-authored-by: Bo <bo@example.com>");
    expect(log).toContain("Add changes the agent left uncommitted");
  });

  it("keeps a record in the run folder", async () => {
    conversation = { ...silence, comments: [comment("This must be paged")] };
    const { folder } = await learn(PAGE);
    expect(JSON.parse(await readFile(join(folder, "run.json"), "utf8"))).toMatchObject({
      ticket: "o/r#7",
      agents: [{ role: "learn" }],
    });
  });
});
