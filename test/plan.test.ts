import { cp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { parseProject } from "../src/hosts/resolve.js";
import {
  parseTicketFile,
  planProblems,
  readPlan,
  renderTicketFile,
  splitCriteria,
  type PlannedTicket,
} from "../src/planning/plan-folder.js";
import {
  leaning,
  changePlan,
  makePlan,
  pins,
  readReview,
  type PlanOptions,
} from "../src/planning/plan.js";
import { Cancelled } from "../src/project/prompter.js";
import { exec, run } from "../src/util/exec.js";
import { Answers, Bench } from "./planning-fakes.js";

const ticket = (id: string, repo: string, ...dependencies: string[]): PlannedTicket => ({
  id,
  title: `Do ${id}`,
  repo,
  dependencies,
  description: "Because",
  criteria: ["It works"],
  references: [],
});

describe("ticket files", () => {
  it("read back as they were written", () => {
    const t = { ...ticket("TASK-2", "acme/web", "TASK-1"), title: 'Say "no": now' };
    t.criteria = ['Given "Blue mug" has 0 in stock, when …, then 409', "Two"];
    const text = renderTicketFile(t, "2026-12-29 16:00");
    expect(text).toContain('- [ ] #1 Given "Blue mug"');
    expect(parseTicketFile(text, "task-2 - x.md")).toMatchObject(t);
  });

  it("keep fields and sections that Backlog.md or people added", () => {
    const text = `---
id: task-7
title: Refuse orders
status: In Progress
priority: high
dependencies:
  - task-1
repo: acme/api
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Customers can order items that have run out.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 An out-of-stock item can't be ordered
  - Given it has 0 in stock
  - Then 409
- [x] #2 Another
<!-- AC:END -->

## Notes

Ask Ada.
`;
    const t = parseTicketFile(text, "task-7 - x.md");
    expect(t).toMatchObject({ id: "TASK-7", dependencies: ["TASK-1"], repo: "acme/api" });
    expect(t.criteria).toEqual([
      "An out-of-stock item can't be ordered Given it has 0 in stock Then 409",
      "Another",
    ]);
    expect(t.description).toBe(
      "Customers can order items that have run out.\n\n## Notes\n\nAsk Ada.",
    );
    const again = renderTicketFile(t, "never");
    expect(again).toContain("priority: high");
    expect(again).toContain("status: In Progress");
  });

  it("need no headings to be read", () => {
    expect(splitCriteria("Just words")).toEqual({ description: "Just words", criteria: [] });
    expect(parseTicketFile("Words", "task-3 - Name.md")).toMatchObject({ id: "TASK-3", repo: "" });
  });
});

describe("what stops a plan", () => {
  const check = (tickets: PlannedTicket[], fresh: string[] = []) =>
    planProblems({ title: "x", tickets }, ["acme/web", "acme/api"], fresh).join("\n");

  it("is a ticket without one of the repositories, criteria or an order that works", () => {
    expect(check([ticket("TASK-1", "acme/web"), ticket("TASK-2", "acme/api", "TASK-1")])).toBe("");
    expect(check([])).toContain("no tickets");
    expect(check([ticket("TASK-1", "acme/nope")])).toContain("isn't one of");
    expect(check([ticket("TASK-1", "")])).toContain("no repo");
    expect(check([{ ...ticket("TASK-1", "acme/web"), criteria: [] }])).toContain("no acceptance");
    expect(check([ticket("TASK-1", "acme/web", "TASK-9")])).toContain("unknown ticket TASK-9");
    expect(
      check([ticket("TASK-1", "acme/web", "TASK-2"), ticket("TASK-2", "acme/api", "TASK-1")]),
    ).toContain("cycle");
  });

  it("is a new repository that two tickets could start", () => {
    const two = [ticket("TASK-1", "acme/web"), ticket("TASK-2", "acme/web")];
    expect(check(two)).toBe("");
    expect(check(two, ["acme/web"])).toContain("TASK-1, TASK-2 could all start first");
    // Waiting through a ticket in another repository counts.
    const through = [
      ticket("TASK-1", "acme/web"),
      ticket("TASK-2", "acme/api", "TASK-1"),
      ticket("TASK-3", "acme/web", "TASK-2"),
    ];
    expect(check(through, ["acme/web"])).toBe("");
  });
});

it("finds criteria that lean on another one", () => {
  const found = leaning("TASK-1", ["Given two items, then 2", "Given the same data as #1, then 3"]);
  expect(found).toEqual(["TASK-1's criterion 2 leans on #1: write out what it needs"]);
  expect(leaning("TASK-1", ["Given order #1, then the text is in #333"])).toEqual([]);
});

it("pins repositories by name, or the only one without", () => {
  const [web, api] = ["acme/web", "gitlab:acme/api"].map(parseProject);
  if (!web || !api) throw new Error();
  expect(pins(["gitlab:acme/api=v1"], [web, api]).get("gitlab:acme/api")).toBe("v1");
  expect(pins(["abc"], [web]).get("acme/web")).toBe("abc");
  expect(() => pins(["abc"], [web, api])).toThrow(/which repository/);
  expect(() => pins(["acme/x=1"], [web])).toThrow(/isn't on the list/);
});

it("reads a review, and sends back one it can't", () => {
  expect(readReview('{"problems":[]}')).toEqual({ value: [] });
  expect(readReview('{"problems":[{"kind":"odd","problem":"x"}]}')).toMatchObject({
    value: [{ kind: "other" }],
  });
  for (const bad of ["", "{", "{}"]) expect(readReview(bad)).toHaveProperty("problems");
});

/** The whole command, with real git and the agents' shell command run here. */
describe("ash plan", () => {
  let bench: Bench;
  let out: string;
  let brief: string;

  const file = (path: string, text: string) =>
    `mkdir -p "$(dirname ${path})"; cat > ${path} <<'EOF'\n${text}\nEOF\n`;
  const task = (n: number, title: string, repo: string, deps = "", criterion = "It says 409") =>
    file(
      `/ash/out/plan/tickets/task-${String(n)}.md`,
      `---\nid: TASK-${String(n)}\ntitle: ${title}\nrepo: ${repo}\ndependencies: [${deps}]\n---\n\n## Description\n\nWhy ${title}\n\n## Acceptance Criteria\n\n- [ ] #1 ${criterion}`,
    );
  const epic =
    file("/ash/out/plan/epic.md", "# Online orders\n\n## Shared design\n\nGET /stock") +
    file("/ash/out/plan/digest.md", "Customers can order online.");
  const reviewed = (...problems: object[]) =>
    file("/ash/out/plan-review.json", JSON.stringify({ problems }));
  /** One script plays both agents: `ROLE` says which is running. */
  const agents = (planner: string, reviewer = reviewed()) =>
    `if [ "$ROLE" = review ]; then\n${reviewer}\nelse\n${planner}\nfi`;
  const good =
    epic + task(1, "Return stock", "acme/api") + task(2, "Show stock", "acme/web", "TASK-1");

  const options = (o: Partial<PlanOptions> = {}): PlanOptions => ({
    briefs: [brief],
    suite: join(bench.dir, "catalog-info.yaml"),
    at: [],
    out,
    ...o,
  });

  beforeEach(async () => {
    bench = await Bench.make();
    out = join(bench.dir, "plan");
    brief = join(bench.dir, "brief.md");
    await writeFile(brief, "People want to order online.\n");
    await bench.commit("acme/api", { "api.txt": "one" });
    await bench.commit("acme/web", { "web.txt": "one" });
    const component = (name: string) =>
      `---\nkind: Component\nmetadata:\n  name: ${name}\n  annotations:\n    backstage.io/source-location: url:https://github.com/acme/${name}/\n`;
    await writeFile(
      join(bench.dir, "catalog-info.yaml"),
      `kind: System\nmetadata: { name: shop }\nspec: { owner: acme }\n${component("api")}${component("web")}`,
    );
  });

  it("writes tickets that a second agent compared with the brief", async () => {
    const looks = `test -f /workspace/api/api.txt && test -f /workspace/web/web.txt && grep -q 'order online' /ash/in/documents/1-brief.md || exit 1\n`;
    const reviewer = `grep -q 'GET /stock' /ash/in/plan/epic.md && grep -q 'acme/web' /ash/in/plan/tickets/task-2.md || exit 1\n${reviewed()}`;
    expect(await makePlan(options(), bench.deps(agents(looks + good, reviewer)))).toBe(true);
    const plan = await readPlan(out);
    expect(plan).toMatchObject({ title: "Online orders", epic: "## Shared design\n\nGET /stock" });
    expect(plan.tickets.map((t) => [t.id, t.repo, t.dependencies])).toEqual([
      ["TASK-1", "acme/api", []],
      ["TASK-2", "acme/web", ["TASK-1"]],
    ]);
    expect(await readdir(join(out, "backlog/tasks"))).toContain("task-2 - Show stock.md");
    const digest = await readFile(join(out, "digest.md"), "utf8");
    expect(digest).toContain("Customers can order online.");
    expect(digest).toContain("- TASK-2 Show stock (acme/web), after TASK-1");
    expect(await readFile(join(out, "brief.md"), "utf8")).toContain("order online");
    expect(bench.agentRuns).toBe(2);
  });

  it("has the planner put right what the review finds, and lists what stays vague", async () => {
    const vague = { kind: "vague", ticket: "TASK-1", criterion: 1, problem: "Which error?" };
    const once = `if grep -q 409 /ash/in/plan/tickets/task-1.md; then\n${reviewed()}\nelse\n${reviewed(vague)}\nfi`;
    const planner = `if grep -q 'Which error' $ASH_PROMPT; then\n${good}\nelse\n${epic}${task(1, "Return stock", "acme/api", "", "It fails")}\nfi`;
    await makePlan(options(), bench.deps(agents(planner, once)));
    expect((await readPlan(out)).tickets).toHaveLength(2);
    expect(await readFile(join(out, "digest.md"), "utf8")).not.toContain("Worth a look");
    await rm(out, { recursive: true });
    // A reviewer that is never happy doesn't hold the plan up.
    await makePlan(options({ fresh: true }), bench.deps(agents(good, reviewed(vague))));
    expect(await readFile(join(out, "digest.md"), "utf8")).toContain("- TASK-1 #1: Which error?");
  });

  it("sends back a plan that can't work, and gives up when it stays that way", async () => {
    const bad = epic + task(1, "Return stock", "acme/other");
    const fixed = `if grep -q "isn't one of" $ASH_PROMPT; then\n${good}\nelse\n${bad}\nfi`;
    await makePlan(options(), bench.deps(agents(fixed)));
    expect((await readPlan(out)).tickets).toHaveLength(2);
    await rm(out, { recursive: true });
    await expect(makePlan(options({ fresh: true }), bench.deps(agents(bad)))).rejects.toThrow(
      /couldn't put this right: TASK-1's repo is acme\/other/,
    );
  });

  it("asks a person, takes changes, and says what it answered itself", async () => {
    const q = file(
      "/ash/out/questions.json",
      JSON.stringify({
        questions: [
          { question: "Refuse or wait?", options: [{ label: "Refuse" }, { label: "Wait" }] },
        ],
      }),
    );
    const planner = `if grep -q 'Drop the website' $ASH_PROMPT; then rm /ash/out/plan/tickets/task-2.md\nelif [ -f /ash/in/answers.md ]; then\n${good}\nelse\n${q}\nfi`;
    const ask = new Answers(["1", "change", "Drop the website", "ready"]);
    await makePlan(options(), bench.deps(agents(planner), ask));
    expect((await readPlan(out)).tickets.map((t) => t.id)).toEqual(["TASK-1"]);
    await rm(out, { recursive: true });
    await makePlan(options({ fresh: true }), bench.deps(agents(planner)));
    expect(await readFile(join(out, "digest.md"), "utf8")).toContain(
      "- Refuse or wait? **Refuse**",
    );
  });

  it("carries on at the review when the draft was finished", async () => {
    await expect(
      makePlan(options(), bench.deps(agents(good, "echo no credit >&2; exit 1"))),
    ).rejects.toThrow(/no credit/);
    await makePlan(options(), bench.deps(agents("exit 1")));
    expect((await readPlan(out)).tickets).toHaveLength(2);
  });

  it("keeps the plan when a person stops after it is saved", async () => {
    const stop = () => {
      throw new Cancelled("Stopped.");
    };
    expect(await makePlan(options(), bench.deps(agents(good), new Answers([stop])))).toBe(true);
    expect((await readPlan(out)).tickets).toHaveLength(2);
  });

  it("changes a plan, starting from what people edited", async () => {
    await makePlan(options(), bench.deps(agents(good)));
    const path = join(out, "backlog/tasks/task-1 - Return stock.md");
    await writeFile(path, (await readFile(path, "utf8")).replace("Why Return", "ADA SAYS Return"));
    const planner = `grep -q 'ADA SAYS' /ash/in/current/tickets/task-1.md && grep -q 'Leave out the site' $ASH_PROMPT || exit 1\n${epic}${task(1, "Return stock", "acme/api")}`;
    await changePlan({ dir: out, what: "Leave out the site" }, bench.deps(agents(planner)));
    expect(await readdir(join(out, "backlog/tasks"))).toEqual(["task-1 - Return stock.md"]);
    await expect(makePlan(options(), bench.deps(agents(good)))).rejects.toThrow(/plan change/);
    // Created tickets live in the tracker.
    await writeFile(path, (await readFile(path, "utf8")).replace("repo:", "ticket: x\nrepo:"));
    await expect(changePlan({ dir: out, what: "x" }, bench.deps(""))).rejects.toThrow(/tracker/);
  });

  it("shows the planner nothing from after a pinned commit", async () => {
    const first = await run(exec, "git", [
      "-C",
      join(bench.dir, "work/acme/web"),
      "rev-parse",
      "HEAD",
    ]);
    await bench.commit("acme/web", { "later.txt": "built already" });
    const look = `test ! -e /workspace/web/later.txt && test "$(git -C /workspace/web -c safe.directory='*' rev-list --all --count)" = 1 || exit 1\n`;
    const planner = look + epic + task(1, "Show stock", "acme/web");
    await makePlan(
      { briefs: [brief], repo: "acme/web", at: [first], out },
      bench.deps(agents(planner)),
    );
    expect((await readPlan(out)).tickets[0]?.repo).toBe("acme/web");
  });

  it("plans a repository that doesn't exist from its description", async () => {
    bench.exists.delete("acme/web");
    const planner = `grep -q "acme/web.*doesn't exist yet" /ash/in/repositories.md || exit 1\n${good}`;
    await makePlan(options(), bench.deps(agents(planner)));
    expect(bench.said.join("\n")).toContain("No code yet in acme/web");
    expect(bench.created).toEqual([]);
  });

  it("never follows a link the agent leaves in place of a folder", async () => {
    const secret = join(bench.dir, "secret");
    await cp(brief, join(secret, "epic.md"));
    await symlink(secret, join(bench.dir, "link"));
    const planner = `rm -rf /ash/out/plan; ln -s ${secret} /ash/out/plan`;
    await expect(makePlan(options(), bench.deps(agents(planner)))).rejects.toThrow(/outside/);
  });
});
