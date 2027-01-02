import { describe, expect, it } from "vitest";
import { GitHub } from "../src/github/client.js";
import { GitHubHost } from "../src/github/host.js";
import { GitLab, GitLabHost } from "../src/gitlab/host.js";
import { nextStatus, showStep, type Status, type Showing } from "../src/hosts/status.js";
import type { Tracker } from "../src/hosts/types.js";
import { Jira, JiraTracker } from "../src/jira/host.js";
import { Linear, LinearTracker } from "../src/linear/host.js";
import { FakeJira } from "./fake-jira.js";

const before = (name: string): Status => ({ id: name, name, stage: "before" });
const started = (name: string): Status => ({ id: name, name, stage: "started" });
const closed = (name: string): Status => ({ id: name, name, stage: "closed" });
const USUAL = [before("Todo"), started("In Progress"), started("In Review"), closed("Done")];

describe("choosing a status", () => {
  const to = (now: Status | undefined, step: Showing, choices = USUAL, names = {}) =>
    nextStatus({ now, choices }, step, names).to?.name;

  it("follows the work with the usual names", () => {
    expect(to(before("Todo"), "in_progress")).toBe("In Progress");
    expect(to(undefined, "in_progress")).toBe("In Progress");
    expect(to(started("In Progress"), "review")).toBe("In Review");
    expect(to(started("In Review"), "in_progress")).toBe("In Progress");
    expect(to(started("In Progress"), "in_progress")).toBeUndefined();
    expect(to(started("In Review"), "review")).toBeUndefined();
  });

  it("never reopens a ticket, nor moves one a person put somewhere finer", () => {
    for (const step of ["in_progress", "review", "reopened"] as const)
      expect(nextStatus({ now: closed("Done"), choices: USUAL }, step)).toEqual({});
    expect(to(started("Testing"), "in_progress")).toBeUndefined();
  });

  it("leaves review when the pull request is closed, and nothing else", () => {
    expect(to(started("In Review"), "reopened")).toBe("In Progress");
    expect(to(before("Todo"), "reopened")).toBeUndefined();
  });

  it("copes with other names", () => {
    const own = [started("Blocked"), started("Design review"), started("En cours")];
    expect(to(before("À faire"), "in_progress", own)).toBe("En cours");
    expect(to(started("En cours"), "review", own)).toBeUndefined();
    expect(to(before("x"), "in_progress", own, { in_progress: "blocked" })).toBe("Blocked");
    expect(to(started("En cours"), "review", own, { review: "Design review" })).toBe(
      "Design review",
    );
    expect(nextStatus({ now: before("x"), choices: own }, "review", { review: "QA" }).why).toBe(
      'there is no open status "QA" it can move to',
    );
    expect(nextStatus({ now: before("x"), choices: [] }, "in_progress").why).toMatch(/no status/);
  });
});

describe("each tracker's own statuses", () => {
  const start = async (tracker: Tracker): Promise<string[]> => {
    const lines: string[] = [];
    await showStep(tracker, 3, "in_progress", undefined, (l) => lines.push(l));
    return lines;
  };
  type Sent = { method: string; url: string; body: unknown };
  const answering = (answer: (c: Sent) => unknown) => {
    const sent: Sent[] = [];
    const fetchFn = ((url: string, init: RequestInit) => {
      const body = init.body ? (JSON.parse(init.body as string) as unknown) : undefined;
      const call = { method: init.method ?? "GET", url, body };
      sent.push(call);
      const reply = answer(call);
      return Promise.resolve(reply instanceof Response ? reply : Response.json(reply));
    }) as unknown as typeof fetch;
    return { fetchFn, sent };
  };

  describe("GitHub", () => {
    const todo = { id: 3, name: "Todo", category: "planned" };
    const doing = { id: 4, name: "In progress", category: "started" };
    const host = (after: object, list: unknown = [todo, doing]) => {
      const { fetchFn, sent } = answering((c) =>
        c.url.endsWith("/planning-statuses") ? list : { status: c.method === "GET" ? todo : after },
      );
      return {
        host: new GitHubHost(new GitHub("t", "", fetchFn), { owner: "o", name: "r" }),
        sent,
      };
    };

    it("sets the issue's status", async () => {
      const gh = host(doing);
      expect(await start(gh.host)).toEqual(['Moved #3 to "In progress"']);
      expect(gh.sent.at(-1)).toEqual({
        method: "PATCH",
        url: "/repos/o/r/issues/3",
        body: { status: "In progress" },
      });
    });

    it("notices when GitHub ignores it, and when there are no statuses", async () => {
      expect((await start(host(todo).host))[0]).toMatch(/Could not update.*triage role/);
      const none = Response.json({ message: "Not Found" }, { status: 404 });
      expect(await start(host(doing, none).host)).toEqual([]);
    });
  });

  it("uses GitLab's statuses, where the plan and version have them", async () => {
    const todo = { id: "gid://1", name: "To do", category: "to_do" };
    const doing = { id: "gid://2", name: "In progress", category: "in_progress" };
    const answer = (definitions: object[]) =>
      answering((c) => {
        const { query } = c.body as { query: string };
        if (query.startsWith("mutation")) return { data: { workItemUpdate: { errors: [] } } };
        const item = {
          id: "gid://item",
          widgets: [{}, { status: todo }],
          workItemType: { widgetDefinitions: definitions },
        };
        return { data: { project: { workItems: { nodes: [item] } } } };
      });
    const host = (fetchFn: typeof fetch) =>
      new GitLabHost(new GitLab("t", "https://gl.test", fetchFn), "g/a");
    const paid = answer([{}, { allowedStatuses: [todo, doing] }]);
    expect(await start(host(paid.fetchFn))).toEqual(['Moved #3 to "In progress"']);
    expect(paid.sent[0]).toMatchObject({
      url: "https://gl.test/api/graphql",
      body: { variables: { path: "g/a", iid: "3" } },
    });
    expect(paid.sent[1]?.body).toMatchObject({
      variables: { id: "gid://item", status: "gid://2" },
    });
    expect(await start(host(answer([{}]).fetchFn))).toEqual([]);
    const old = answering(() => ({
      errors: [
        { message: "No such type WorkItemWidgetStatus, so it can't be a fragment condition" },
      ],
    }));
    expect(await start(host(old.fetchFn))).toEqual([]);
  });

  it("uses the Linear team's states, in their order", async () => {
    const state = (id: string, type: string, position: number) => ({
      id,
      name: id,
      type,
      position,
    });
    const ln = answering(() => ({
      data: {
        issue: {
          id: "i3",
          state: state("Todo", "unstarted", 1),
          team: {
            states: {
              nodes: [state("Shipping", "started", 3), state("Hacking", "started", 2)],
            },
          },
        },
      },
    }));
    const tracker = new LinearTracker(new Linear("k", undefined, ln.fetchFn), "ASH");
    expect(await start(tracker)).toEqual(['Moved ASH-3 to "Hacking"']);
    expect(ln.sent.at(-1)?.body).toMatchObject({
      variables: { id: "i3", input: { stateId: "Hacking" } },
    });
  });

  it("makes the moves a Jira workflow allows, and says when there are none", async () => {
    const jira = new FakeJira();
    jira.add("ASH-3");
    const tracker = new JiraTracker(new Jira("https://a.test", "e", "t", jira.fetch), "ASH");
    expect((await start(tracker))[0]).toMatch(/^ASH-3 stays in "To Do": there is no status/);
    jira.transitions = [
      { id: "31", to: { name: "Done", statusCategory: { key: "done" } } },
      { id: "21", to: { name: "In Progress", statusCategory: { key: "indeterminate" } } },
    ];
    expect(await start(tracker)).toEqual(['Moved ASH-3 to "In Progress"']);
    expect(jira.calls.at(-1)?.body).toEqual({ transition: { id: "21" } });
    expect(await start(tracker)).toEqual([]);
  });
});
