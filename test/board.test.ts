import { describe, expect, it } from "vitest";
import { boardAddress } from "../src/board/address.js";
import type { Board, Card } from "../src/board/board.js";
import { ADD_MUTATION, GitHubBoard, MOVE_MUTATION } from "../src/board/github.js";
import { epicState, matchColumns, ticketState, ticketsUnderReview } from "../src/board/rules.js";
import { BoardSync, type BoardSyncOptions } from "../src/board/sync.js";
import { GitHubError } from "../src/github/client.js";
import type { Hosts, Issue, PullRequest, Tracker } from "../src/hosts/types.js";
import { parseConfig } from "../src/project/config.js";
import { Places } from "./fake-trackers.js";

const URL = "https://github.com/users/ada/projects/3";
const label = (...names: string[]) => ({ labels: names.map((name) => ({ name })) });
const ticket = (over: Partial<Issue> = {}): Issue => ({
  number: 1,
  title: "A ticket",
  body: "",
  state: "open",
  html_url: "",
  labels: [],
  ...over,
});
const pull = (over: { ref?: string; body?: string }): PullRequest =>
  ({ body: over.body ?? "", head: { ref: over.ref ?? "topic", sha: "a" } }) as PullRequest;

describe("board rules", () => {
  it.each([
    [{}, "not_started"],
    [label("ash:go"), "not_started"],
    [label("ash:planning"), "planning"],
    [label("ash:plan-review"), "waiting"],
    [label("ash:working", "ash:pr-open"), "building"],
    [label("ash:needs-human", "ash:pr-open"), "waiting"],
    [label("ash:pr-open"), "review"],
    [{ state: "closed" as const, ...label("ash:pr-open") }, "done"],
  ])("a ticket with %j is %s", (over, state) => {
    expect(ticketState(ticket(over), false)).toBe(state);
  });

  it("counts a person's pull request that says it closes a ticket", () => {
    const { tracker } = { tracker: new Places("o/r").at("o/r") };
    const keys = ticketsUnderReview(
      [
        pull({ body: "Closes #4, #5\n\nFixes: o/api#9. See #6" }),
        pull({ ref: "ash/7-add-search" }),
        pull({ body: "This closes the gap in #8" }),
      ],
      tracker,
    );
    expect([...keys].sort()).toEqual(["o/api#9", "o/r#4", "o/r#7"]);
    expect(ticketState(ticket(), true)).toBe("review");
  });

  it("works an epic out from its tickets", () => {
    const epic = ticket();
    expect(epicState(epic, [])).toBe("not_started");
    expect(epicState(epic, ["not_started", undefined])).toBe("not_started");
    expect(epicState(epic, ["not_started", "waiting"])).toBe("in_progress");
    expect(epicState(epic, ["done", "not_started"])).toBe("in_progress");
    expect(epicState(epic, ["done", undefined])).toBe("in_progress");
    expect(epicState(epic, ["done", "done"])).toBe("done");
    expect(epicState({ ...epic, state: "closed" }, ["not_started"])).toBe("done");
  });

  it("finds a board's usual columns, whether it has three or more", () => {
    const three = matchColumns({}, ["Todo", "In Progress", "Done"]);
    expect(three.not_started).toEqual(["Todo"]);
    for (const s of ["planning", "building", "waiting", "review", "in_progress"] as const)
      expect(three[s]).toEqual(["In Progress"]);
    const five = matchColumns({}, ["Backlog", "Ready", "In progress", "In review", "Done"]);
    expect(five).toMatchObject({ not_started: ["Backlog", "Ready"], review: ["In review"] });
  });

  it("takes the project's own columns, and says what is wrong with them", () => {
    const { board } = parseConfig(
      `board: { url: "${URL}", columns: { not_started: [Later, Next], in_progress: Now, waiting: Stuck, done: Shipped } }`,
    );
    const columns = ["Later", "Next", "Now", "Stuck", "In review", "Shipped"];
    const used = matchColumns(board?.columns ?? {}, columns);
    expect(used).toMatchObject({
      not_started: ["Later", "Next"],
      waiting: ["Stuck"],
      review: ["Now"],
    });
    expect(() => matchColumns({ done: ["Finished"] }, columns)).toThrow(
      'names "Finished", which the board has no column for. It has "Later"',
    );
    expect(() => matchColumns({}, ["A", "B"])).toThrow("Set board.columns.in_progress");
  });

  it("knows a GitHub Project's address, and refuses others", () => {
    expect(boardAddress(`${URL}/views/2?pane=info`)).toMatchObject({ login: "ada", number: 3 });
    expect(boardAddress("https://github.com/orgs/acme/projects/12")).toMatchObject({
      owner: "organization",
    });
    expect(() => parseConfig("board: { url: https://trello.com/b/x }")).toThrow(
      "isn't a board Ash knows",
    );
  });
});

/** A board in memory, with cards by the ticket's title. */
class FakeBoard implements Board {
  name = "the board";
  columns = ["Todo", "In Progress", "Done"];
  cards = new Map<string, Card>();
  writes: string[] = [];
  reads = 0;
  readOnly: string | undefined;
  noEpics?: string;
  failOn: string | undefined;

  whyNotFrom(tracker: Tracker): string | undefined {
    return tracker.kind === "github" ? undefined : `it can't hold tickets from ${tracker.name}`;
  }
  read() {
    this.reads += 1;
    return Promise.resolve({
      columns: this.columns,
      find: (t: Issue) => this.cards.get(t.title),
      ...(this.readOnly ? { readOnly: this.readOnly } : {}),
    });
  }
  add(t: Issue): Promise<Card> {
    if (this.failOn === t.title) return Promise.reject(new Error("502 Bad Gateway"));
    this.writes.push(`add ${t.title}`);
    const card: Card = { id: t.title };
    this.cards.set(t.title, card);
    return Promise.resolve(card);
  }
  move(card: Card, column: string): Promise<void> {
    this.writes.push(`${card.id} -> ${column}`);
    card.column = column;
    return Promise.resolve();
  }
  where(id: string): string | undefined {
    return this.cards.get(`Ticket ${id}`)?.column;
  }
}

function setup(names: string[], config = "", opts: Partial<BoardSyncOptions> = {}) {
  const places = new Places(...names);
  const board = new FakeBoard();
  const lines: string[] = [];
  const pulls: PullRequest[] = [];
  const clock = { now: new Date("2026-12-31T10:00:00Z") };
  /** Tickets that changed since the last look. */
  const changed = new Set<string>();
  const sinces: (Date | undefined)[] = [];
  const projects = names.map((name): Hosts => {
    const tracker = Object.assign(places.at(name), {
      allIssues: (since?: Date) => {
        sinces.push(since);
        return Promise.resolve(
          [...places.issues]
            .filter(([k]) => k.startsWith(`${name}#`) && (!since || changed.has(k)))
            .map(([, i]) => i),
        );
      },
    });
    const forge = { path: name, openPulls: () => Promise.resolve(pulls) };
    return { tracker, forge, elsewhere: places } as unknown as Hosts;
  });
  const settings = parseConfig(`board: { url: "${URL}"${config} }`).board;
  const sync = new BoardSync({
    projects,
    settings: () => Promise.resolve(settings),
    open: () => Promise.resolve(board),
    now: () => clock.now,
    log: (l) => lines.push(l),
    ...opts,
  });
  const later = (secs: number): void => {
    clock.now = new Date(clock.now.getTime() + secs * 1000);
  };
  return { places, board, sync, lines, pulls, changed, later, sinces };
}

describe("keeping a board up to date", () => {
  it("adds every ticket in its place, but not those left out", async () => {
    const { places, board, sync } = setup(["o/r", "o/api"], ", exclude: [internal]");
    places.add("o/r#2", label("ash:working"));
    places.add("o/r#1");
    places.add("o/r#3", { state: "closed", state_reason: "completed" });
    places.add("o/r#4", { state: "closed", state_reason: "not_planned" });
    places.add("o/r#5", { state: "closed", state_reason: "duplicate" });
    places.add("o/r#6", label("Internal"));
    places.add("o/api#1");
    await sync.sync();
    expect([...board.cards].map(([k, c]) => `${k}: ${c.column ?? ""}`)).toEqual([
      "Ticket o/r#1: Todo",
      "Ticket o/r#2: In Progress",
      "Ticket o/r#3: Done",
      "Ticket o/api#1: Todo",
    ]);
    expect(board.reads).toBe(1);
    expect(sync.problems()).toEqual([]);
  });

  it("reads only what changed, then everything, which puts back moves made by hand", async () => {
    const { places, board, sync, changed, later, sinces } = setup(["o/r"]);
    places.add("o/r#1");
    places.add("o/r#2");
    await sync.sync();
    board.writes = [];
    later(30);
    places.add("o/r#1", label("ash:planning"));
    changed.add("o/r#1");
    const card = board.cards.get("Ticket o/r#2");
    if (card) card.column = "Done";
    await sync.sync();
    expect(board.writes).toEqual(["Ticket o/r#1 -> In Progress"]);
    expect(sinces).toEqual([undefined, new Date("2026-12-31T09:58:00Z")]);
    later(300);
    await sync.sync();
    expect(board.writes).toEqual(["Ticket o/r#1 -> In Progress", "Ticket o/r#2 -> Todo"]);
    expect(board.reads).toBe(2);
  });

  it("moves an epic with its tickets, in every repository", async () => {
    const { places, board, sync, changed, later, pulls } = setup(["o/r", "o/api"]);
    places.add("o/r#1", label("ash:epic"));
    places.add("o/r#2", { state: "closed", state_reason: "not_planned" });
    places.add("o/api#1");
    places.parents.set("o/r#2", "o/r#1").set("o/api#1", "o/r#1");
    await sync.sync();
    expect(board.where("o/r#1")).toBe("Todo");
    later(30);
    pulls.push(pull({ body: "Closes o/api#1" }));
    changed.add("o/api#1");
    await sync.sync();
    expect(board.where("o/api#1")).toBe("In Progress");
    expect(board.where("o/r#1")).toBe("In Progress");
    later(30);
    places.add("o/api#1", { state: "closed", state_reason: "completed" });
    await sync.sync();
    expect(board.where("o/r#1")).toBe("Done");
  });

  it("leaves archived cards, and columns that already show the state", async () => {
    const { places, board, sync } = setup(["o/r"], ", columns: { not_started: [Todo, Next] }");
    board.columns.push("Next");
    places.add("o/r#1");
    places.add("o/r#2", label("ash:working"));
    board.cards.set("Ticket o/r#1", { id: "a", column: "Next" });
    board.cards.set("Ticket o/r#2", { id: "b", column: "Done", archived: true });
    await sync.sync();
    expect(board.writes).toEqual([]);
  });

  it("changes nothing in check mode, and says what it would do", async () => {
    const { places, board, sync, lines } = setup(["o/r"], "", { check: true });
    board.readOnly = "Ash can see the board but not change it";
    places.add("o/r#1");
    places.add("o/r#2", label("ash:needs-human"));
    board.cards.set("Ticket o/r#2", { id: "b", column: "Todo" });
    await sync.sync();
    expect(board.writes).toEqual([]);
    expect(sync.changed).toBe(2);
    expect(lines).toEqual([
      'o/r #1 "Ticket o/r#1": would be added to "Todo": it is not started',
      'o/r #2 "Ticket o/r#2": would move from "Todo" to "In Progress": it is waiting for a person',
      "o/r: board: Ash can see the board but not change it",
    ]);
  });

  it("says once what it can't do, and carries on with the rest", async () => {
    const { places, board, sync, lines, later } = setup(["o/r", "linear:OPS"]);
    board.noEpics = "this tool has none";
    places.add("o/r#1", label("ash:epic"));
    places.add("o/r#2");
    places.add("o/r#3");
    places.add("linear:OPS#1");
    board.failOn = "Ticket o/r#2";
    await sync.sync();
    later(600);
    await sync.sync();
    expect([...board.cards.keys()]).toEqual(["Ticket o/r#3"]);
    const problems = [
      "o/r: board: epics are left out: this tool has none",
      "o/r: board: #2: 502 Bad Gateway",
      "linear:OPS: board: it can't hold tickets from linear:OPS",
    ];
    expect(sync.problems().sort()).toEqual([...problems].sort());
    for (const p of problems) expect(lines.filter((l) => l === p)).toHaveLength(1);
    board.failOn = undefined;
    later(600);
    await sync.sync();
    expect(board.where("o/r#2")).toBe("Todo");
  });

  it("writes nothing to a board it may only read", async () => {
    const { places, board, sync } = setup(["o/r"]);
    places.add("o/r#1");
    board.readOnly = "no write access";
    await sync.sync();
    expect(board.writes).toEqual([]);
    expect(sync.problems()).toEqual(["o/r: board: no write access"]);
  });
});

describe("a GitHub Project", () => {
  const at = boardAddress(URL);
  if (!at) throw new Error("bad address");
  const page = (over: object = {}, items: object = {}) => ({
    data: {
      owner: {
        projectV2: {
          id: "P",
          title: "Roadmap",
          closed: false,
          viewerCanUpdate: true,
          field: {
            id: "F",
            options: [
              { id: "t", name: "Todo" },
              { id: "d", name: "Done" },
            ],
          },
          items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [], ...items },
          ...over,
        },
      },
    },
  });
  type Sent = { query: string; variables: Record<string, unknown> };
  const board = (answer: (sent: Sent) => unknown) => {
    const sent: Sent[] = [];
    const request = <T>(_m: string, _p: string, body?: unknown): Promise<T> => {
      sent.push(body as Sent);
      const reply = answer(body as Sent);
      return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply as T);
    };
    return { sent, board: new GitHubBoard({ request }, at) };
  };
  const item = (id: string, content: object | null, column?: string) => ({
    id,
    isArchived: false,
    content,
    fieldValueByName: column ? { name: column } : null,
  });

  it("reads every page, and adds and moves cards", async () => {
    const { board: b, sent } = board(({ query, variables }) => {
      if (query === ADD_MUTATION)
        return { data: { addProjectV2ItemById: { item: item("I3", null) } } };
      if (query === MOVE_MUTATION)
        return { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: "I3" } } } };
      return variables.after
        ? page({}, { nodes: [item("I2", { id: "N2" }), item("X", {})] })
        : page(
            {},
            {
              pageInfo: { hasNextPage: true, endCursor: "c" },
              nodes: [item("I1", { id: "N1" }, "Done"), null, item("Y", null)],
            },
          );
    });
    const state = await b.read();
    expect(state.columns).toEqual(["Todo", "Done"]);
    expect(state.readOnly).toBeUndefined();
    expect(state.find(ticket({ node_id: "N1" }))).toMatchObject({ id: "I1", column: "Done" });
    expect(state.find(ticket({ node_id: "N2" }))?.column).toBeUndefined();
    const added = ticket({ node_id: "N3" });
    const card = await b.add(added);
    await b.move(card, "Todo");
    expect(sent.at(-1)?.variables).toEqual({ project: "P", item: "I3", field: "F", option: "t" });
    expect(state.find(added)?.column).toBe("Todo");
  });

  it.each([
    [{ data: null, errors: [{ type: "INSUFFICIENT_SCOPES", message: "needs read:project" }] }],
    [{ data: null, errors: [{ type: "FORBIDDEN", message: "Resource not accessible" }] }],
    [
      {
        data: { owner: { projectV2: null } },
        errors: [{ type: "NOT_FOUND", message: "Could not resolve" }],
      },
    ],
    [new GitHubError(401, "POST", "/graphql", "Bad credentials")],
  ])("says what the sign-in needs when GitHub refuses: %j", async (reply) => {
    await expect(board(() => reply).board.read()).rejects.toThrow("gh auth refresh -s project");
  });

  it("doesn't blame the sign-in for a rate limit", async () => {
    const limited = new GitHubError(403, "POST", "/graphql", "You have exceeded a rate limit");
    await expect(board(() => limited).board.read()).rejects.toBe(limited);
  });

  it("explains a board it can't use", async () => {
    const readOnly = await board(() => page({ viewerCanUpdate: false })).board.read();
    expect(readOnly.readOnly).toContain('can see the GitHub Project "Roadmap" but not change it');
    expect((await board(() => page({ closed: true })).board.read()).readOnly).toContain("closed");
    await expect(board(() => page({ field: null })).board.read()).rejects.toThrow('no "Status"');
  });
});
