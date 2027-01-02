import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { epicText, loadEpicTree } from "../src/hosts/epic.js";
import type { Issue } from "../src/hosts/types.js";
import { applyPlan, lookalike, withSection } from "../src/planning/apply.js";
import { readPlan, writePlan, type PlannedTicket } from "../src/planning/plan-folder.js";
import { changePlan } from "../src/planning/plan.js";
import { projectName, ticketsName } from "../src/hosts/resolve.js";
import type { PlanningDeps } from "../src/planning/suite.js";
import { Places } from "./fake-trackers.js";
import { Answers, Bench } from "./planning-fakes.js";

const ticket = (n: number, repo: string, over: Partial<PlannedTicket> = {}): PlannedTicket => ({
  id: `TASK-${String(n)}`,
  title: `Do part ${["zero", "one", "two", "three", "four"][n] ?? "?"}`,
  repo,
  dependencies: [],
  description: "People need this.",
  criteria: ['Given "Mug", when a, then 409'],
  references: [],
  ...over,
});

const component = (name: string, project: string, extra = ""): string => {
  const [, gitlab, path = project] = /^(gitlab:)?(.+)$/.exec(project) ?? [];
  return `---
apiVersion: backstage.io/v1alpha1
kind: Component
metadata:
  name: ${name}
  description: The ${name}
  annotations:
    backstage.io/source-location: url:https://${gitlab ? "gitlab" : "github"}.com/${path}/
${extra}spec: { type: service, lifecycle: production, owner: acme, system: shop }
`;
};
const system = `apiVersion: backstage.io/v1alpha1
kind: System
metadata: { name: shop, annotations: { ash-epics: "component:web" } }
spec: { owner: acme }
`;

async function planned(tickets: PlannedTicket[], catalog: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ash-apply-"));
  await writePlan(
    dir,
    {
      title: "Online orders",
      epic: "## Shared design\n\nTASK-1 returns `in_stock`.\n\n## Acceptance criteria\n\n- [ ] #1 Given all, then done",
      digest: "d",
      tickets,
    },
    { brief: "b", catalog, now: new Date("2026-12-29T16:00:00Z") },
  );
  return dir;
}

async function setup(places: Places, repos: string[], ask?: Answers) {
  const bench = await Bench.make();
  for (const r of repos) bench.exists.add(r);
  const deps: PlanningDeps = {
    ...bench.deps("true", ask),
    trackers: (projects) =>
      Promise.resolve({
        trackers: projects.map((p) =>
          places.at(p.tickets ? ticketsName(p.tickets) : projectName(p)),
        ),
        elsewhere: places,
      }),
  };
  return { bench, deps };
}

const catalog = system + component("web", "acme/web") + component("api", "acme/api");
const both = ["acme/web", "acme/api"];

describe("creating a plan's tickets", () => {
  it("creates the epic and tickets in order, with the tracker's own links", async () => {
    const p = new Places(...both);
    p.add("acme/web#1", { title: "Something else" });
    const ask = new Answers(["yes"]);
    const { deps, bench } = await setup(p, both, ask);
    const dir = await planned(
      [
        ticket(1, "acme/web", {
          dependencies: ["TASK-2"],
          description: "Shows what TASK-2 returns. TASK-3 comes later.",
        }),
        ticket(2, "acme/api"),
        ticket(3, "acme/web", { dependencies: ["TASK-1", "TASK-2"] }),
      ],
      catalog,
    );
    expect(await applyPlan({ dir }, deps)).toBe(true);
    expect(ask.asked).toEqual(["Create the epic in acme/web and 3 tickets?"]);
    expect(p.writes.filter((w) => w.startsWith("create"))).toEqual([
      "create acme/web#2",
      "create acme/api#1",
      "create acme/web#3",
      "create acme/web#4",
    ]);
    expect(p.blocked.get("acme/web#3")).toEqual(["acme/api#1"]);
    expect(p.blocked.get("acme/web#4")).toEqual(["acme/web#3", "acme/api#1"]);
    expect([...p.parents.keys()]).toEqual(["acme/api#1", "acme/web#3", "acme/web#4"]);

    const epic = p.issues.get("acme/web#2");
    expect(epic?.labels).toEqual([{ name: "ash:epic" }]);
    // "#1" would link to an unrelated ticket, and TASK-1 means nothing in a tracker.
    expect(epic?.body).toContain("- [ ] Given all, then done");
    expect(epic?.body).toContain("#3 returns `in_stock`");
    expect(epic?.body).toContain("## Dependency tree");
    expect(epic?.body).not.toContain("## Tickets");
    const web = p.issues.get("acme/web#3");
    expect(web?.body).toBe(
      'Shows what acme/api#1 returns. #4 comes later.\n\n## Acceptance criteria\n\n- [ ] Given "Mug", when a, then 409\n',
    );
    expect(web?.labels).toEqual([]);

    const plan = await readPlan(dir);
    expect(plan.ticket).toBe("https://github.com/acme/web/issues/2");
    expect(plan.tickets.map((t) => t.ticket)).toEqual([
      "https://github.com/acme/web/issues/3",
      "https://github.com/acme/api/issues/1",
      "https://github.com/acme/web/issues/4",
    ]);
    expect(plan.tickets[0]?.references).toEqual(["https://github.com/acme/web/issues/3"]);
    expect(bench.said.join("\n")).toContain("ash serve --repo acme/web --repo acme/api");
    await expect(changePlan({ dir, what: "x" }, deps)).rejects.toThrow(/created already/);

    // Again: nothing is left to do.
    p.writes.length = 0;
    expect(await applyPlan({ dir }, { ...deps, ask: undefined })).toBe(true);
    expect(p.writes).toEqual([]);
    expect(p.blocked.get("acme/web#4")).toHaveLength(2);
  });

  it("creates nothing if it can't ask and wasn't told yes", async () => {
    const p = new Places("acme/web");
    const { deps, bench } = await setup(p, ["acme/web"]);
    const dir = await planned([ticket(1, "acme/web")], system + component("web", "acme/web"));
    expect(await applyPlan({ dir }, deps)).toBe(false);
    expect(p.writes).toEqual([]);
    expect(bench.said.at(-1)).toMatch(/Nothing was created.*--yes to create the epic .*1 ticket/);
  });

  it("carries on after a failure, even one before it could note a ticket down", async () => {
    const p = new Places(...both);
    const { deps } = await setup(p, both);
    const dir = await planned(
      [ticket(1, "acme/api"), ticket(2, "acme/web", { dependencies: ["TASK-1"] })],
      catalog,
    );
    p.failOn = "Do part two";
    await expect(applyPlan({ dir, yes: true }, deps)).rejects.toThrow(
      /TASK-2 isn't finished: 502.*carry on/s,
    );
    // As if the ticket was made, but Ash stopped before writing its address.
    const file = join(dir, "backlog/tasks/task-1 - Do part one.md");
    const text = await readFile(file, "utf8");
    expect(text).toContain("ticket: https://github.com/acme/api/issues/1");
    await writeFile(file, text.replace(/^ticket:.*\n/m, "").replace(/^references:\n.*\n/m, ""));
    expect(await applyPlan({ dir, yes: true }, deps)).toBe(true);
    expect(p.issues.size).toBe(3);
    expect(p.blocked.get("acme/web#2")).toEqual(["acme/api#1"]);
    expect(p.parents.size).toBe(2);
  });

  it("writes links down where a tracker has none, and reads them back", async () => {
    const names = ["gitlab:acme/web", "acme/api", "linear:OPS"];
    const p = new Places(...names);
    p.noLinks.add("gitlab:acme/web");
    const linear = '    ash-tickets: "linear:OPS"\n';
    const { deps } = await setup(p, ["acme/web", "acme/api", "acme/ops"]);
    const dir = await planned(
      [
        ticket(1, "acme/api"),
        ticket(2, "gitlab:acme/web", { dependencies: ["TASK-1"] }),
        ticket(3, "gitlab:acme/web", { dependencies: ["TASK-2"] }),
        ticket(4, "acme/ops", { dependencies: ["TASK-3"] }),
      ],
      system +
        component("web", "gitlab:acme/web") +
        component("api", "acme/api") +
        component("ops", "acme/ops", linear),
    );
    expect(await applyPlan({ dir, yes: true }, deps)).toBe(true);
    expect(p.issues.get("gitlab:acme/web#2")?.body).toMatch(
      /^Part of #1\n\nPeople.*## Blocked by\n\n- https:\/\/github.com\/acme\/api\/issues\/1\n$/s,
    );
    expect(p.issues.get("gitlab:acme/web#3")?.body).toContain("## Blocked by\n\n- #2\n");
    expect(p.issues.get("linear:OPS#1")?.body).toMatch(
      /^Part of https:\/\/gitlab.com\/acme\/web\/-\/issues\/1\n/,
    );
    const tree = await loadEpicTree(p.at("gitlab:acme/web"), 1, p);
    expect(tree.tickets.map((t) => [t.key, t.blockedBy])).toEqual([
      ["acme/api#1", []],
      ["#2", ["acme/api#1"]],
      ["#3", ["#2"]],
      ["OPS-1", ["#3"]],
    ]);
    p.writes.length = 0;
    expect(await applyPlan({ dir, yes: true }, deps)).toBe(true);
    expect(p.writes).toEqual([]);
  });

  it("asks about tickets that look like ones already there", async () => {
    const p = new Places(...both);
    p.add("acme/api#7", {
      title: "Return the stock level for items",
      html_url: "https://github.com/acme/api/issues/7",
    });
    p.add("acme/api#8", { title: "return stock levels.", state: "closed" });
    const ask = new Answers(["use", "yes"]);
    const { deps } = await setup(p, both, ask);
    const dir = await planned(
      [
        ticket(1, "acme/api", { title: "Return stock levels for each item" }),
        ticket(2, "acme/web", { dependencies: ["TASK-1"] }),
      ],
      catalog,
    );
    expect(await applyPlan({ dir }, deps)).toBe(true);
    expect(ask.asked[0]).toContain("looks like #7 Return the stock level for items");
    expect(ask.asked[1]).toBe("Create the epic in acme/web and 1 ticket?");
    expect(p.blocked.get("acme/web#2")).toEqual(["acme/api#7"]);
    expect(p.issues.get("acme/api#7")?.body).toBe("");
  });

  it("creates nothing while a repository is missing, or when told not to", async () => {
    const p = new Places(...both);
    const dir = await planned([ticket(1, "acme/api")], catalog);
    const alone = await setup(p, ["acme/web"]);
    expect(await applyPlan({ dir }, alone.deps)).toBe(false);
    expect(alone.bench.said.join("\n")).toContain("No tickets were created");
    expect(alone.bench.created).toEqual([]);
    const ask = new Answers(["private", "no"]);
    const { deps, bench } = await setup(p, ["acme/web"], ask);
    expect(await applyPlan({ dir }, deps)).toBe(false);
    expect(bench.created).toMatchObject([
      { path: "acme/api", private: true, description: "The api" },
    ]);
    expect(p.issues.size).toBe(0);
  });

  it("takes a folder that people wrote, and says what is wrong with one", async () => {
    const p = new Places(...both);
    const { deps } = await setup(p, both);
    const dir = await mkdtemp(join(tmpdir(), "ash-hand-"));
    await mkdir(join(dir, "backlog/tasks"), { recursive: true });
    await writeFile(join(dir, "backlog/config.yml"), "project_name: By hand\n");
    const file = join(dir, "backlog/tasks/task-1 - One.md");
    await writeFile(file, "---\nid: 1\ntitle: One # a note\nrepo: acme/api\n---\n\nWhy.\n");
    await expect(applyPlan({ dir, yes: true }, deps)).rejects.toThrow(
      /TASK-1 has no acceptance criteria/,
    );
    const body = "\nWhy.\n\n## Acceptance Criteria\n\n- Given a, then b\n\n## Extra\n\nKept.\n";
    await writeFile(file, `---\nid: 1\ntitle: One # a note\nrepo: acme/api\n---\n${body}`);
    expect(await applyPlan({ dir, yes: true }, deps)).toBe(true);
    expect(await readFile(file, "utf8")).toBe(
      `---\nid: 1\ntitle: One # a note\nrepo: acme/api\nreferences:\n  - https://github.com/acme/api/issues/2\nticket: https://github.com/acme/api/issues/2\n---\n${body}`,
    );
    expect((await readPlan(dir)).ticket).toBe("https://github.com/acme/api/issues/1");
    await writeFile(file, (await readFile(file, "utf8")).replace(/api\/issues/g, "web/issues"));
    await expect(applyPlan({ dir, yes: true }, deps)).rejects.toThrow(
      /isn't a ticket in acme\/api/,
    );
  });

  it("labels tickets with their repository when a Linear team is shared", async () => {
    const p = new Places("linear:SHOP");
    const linear = '    ash-tickets: "linear:SHOP"\n';
    const { deps } = await setup(p, both);
    const dir = await planned(
      [ticket(1, "acme/api"), ticket(2, "acme/web", { dependencies: ["TASK-1"] })],
      system + component("web", "acme/web", linear) + component("api", "acme/api", linear),
    );
    expect(await applyPlan({ dir, yes: true }, deps)).toBe(true);
    const labels = (n: number) =>
      p.issues.get(`linear:SHOP#${String(n)}`)?.labels.map((l) => l.name);
    expect([labels(1), labels(2), labels(3)]).toEqual([
      ["ash:epic", "acme/web"],
      ["acme/api"],
      ["acme/web"],
    ]);
  });
});

describe("helpers", () => {
  it("finds a ticket that says the same thing, and leaves others alone", () => {
    const open = ["Show stock on the page", "Add a header", "Show prices"].map(
      (title, i) => ({ number: i, title }) as Issue,
    );
    expect(lookalike("Shows the stock on a page", open)).toMatchObject({
      same: false,
      issue: { number: 0 },
    });
    expect(lookalike("add a Header.", open)).toMatchObject({ same: true });
    expect(lookalike("Add a footer", open)).toBeUndefined();
    expect(lookalike("Show orders", open)).toBeUndefined();
  });

  it("adds to a section where there is one", () => {
    expect(withSection("Hi", "Tickets", ["- #1"])).toBe("Hi\n\n## Tickets\n\n- #1\n");
    expect(withSection("## Tickets\n\n- #1\n\n## Next\nx", "Tickets", ["- #2"])).toBe(
      "## Tickets\n\n- #1\n- #2\n\n## Next\nx",
    );
    expect(withSection("Hi", "Tickets", [])).toBe("Hi");
  });
});

describe("the epic a builder reads", () => {
  it("leaves out one in another kind of tracker that Ash can't write to", async () => {
    const p = new Places("gitlab:x/y", "acme/api");
    p.add("gitlab:x/y#1", { body: "Design" });
    const child = p.add("acme/api#2", { body: "Part of https://gitlab.com/x/y/-/issues/1" });
    let mine = false;
    Object.assign(p.at("gitlab:x/y"), { ours: () => Promise.resolve(mine) });
    const read = () => epicText(p.at("acme/api"), child, p, () => undefined);
    expect(await read()).toBeUndefined();
    mine = true;
    expect(await read()).toContain("Design");
  });

  it("gives its text, unless someone who can't write to the ticket's project wrote it", async () => {
    const p = new Places(...both);
    p.add("acme/web#1", {
      title: "Orders",
      body: "The design\n\n<!-- ash:tree:start -->\ntree\n<!-- ash:tree:end -->\n",
    });
    const child = p.add("acme/api#2");
    p.parents.set("acme/api#2", "acme/web#1");
    const lines: string[] = [];
    const api = Object.assign(p.at("acme/api"), {
      trusts: (w: string) => Promise.resolve(w === "o"),
    });
    const read = () => epicText(api, child, p, (l) => lines.push(l));
    expect(await read()).toBe("# acme/web#1 Orders\n\nThe design\n");
    p.writers = ["o", "stranger"];
    expect(await read()).toBeUndefined();
    expect(lines).toEqual([
      "Leaving out the epic acme/web#1: stranger wrote it and can't write to acme/api",
    ]);
    // A written link is no safer: its text can change after the ticket was released.
    p.parents.clear();
    const written = p.add("acme/api#4", { body: "Part of acme/web#1" });
    expect(await epicText(api, written, p, () => undefined)).toBeUndefined();
    p.writers = ["o"];
    expect(await epicText(api, written, p, () => undefined)).toContain("The design");
    expect(await epicText(api, p.add("acme/api#3"), p, (l) => lines.push(l))).toBeUndefined();
    expect(lines).toHaveLength(1);
  });
});
