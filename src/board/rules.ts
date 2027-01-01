/** What a board should show, worked out from tickets alone. Nothing here knows about any board tool. */
import { LABELS } from "../hosts/labels.js";
import { keyOf, ticketIn, type Sites } from "../hosts/links.js";
import { ticketOfPull, type Issue, type PullRequest, type Tracker } from "../hosts/types.js";
import { BoardError } from "./board.js";

/** Where a ticket is in Ash's workflow. The four in the middle all count as in progress. */
export const STATES = ["not_started", "planning", "building", "waiting", "review", "done"] as const;
export type State = (typeof STATES)[number];

/** How each state reads to a person. */
export const STATE_NAMES: Record<State | "in_progress", string> = {
  not_started: "not started",
  planning: "planning",
  building: "building",
  waiting: "waiting for a person",
  review: "open for review",
  in_progress: "in progress",
  done: "done",
};

export const hasLabel = (issue: Issue, name: string): boolean =>
  issue.labels.some((l) => l.name.toLowerCase() === name.toLowerCase());

export const isEpic = (issue: Issue): boolean => hasLabel(issue, LABELS.epic);

/** Closed without being done: not planned, or a duplicate of another. */
export const isDropped = (issue: Issue): boolean =>
  issue.state === "closed" && ["not_planned", "duplicate"].includes(issue.state_reason ?? "");

/** Whether a ticket belongs on the board. */
export const belongs = (issue: Issue, exclude: readonly string[]): boolean =>
  !isDropped(issue) && !exclude.some((label) => hasLabel(issue, label));

/** What Ash itself is doing with an open ticket, from its labels. Undefined if it isn't on it. */
export function ashState(issue: Issue): State | undefined {
  if (issue.state === "closed") return undefined;
  if (hasLabel(issue, LABELS.planning)) return "planning";
  if (hasLabel(issue, LABELS.running)) return "building";
  if (hasLabel(issue, LABELS.needsHuman) || hasLabel(issue, LABELS.planReview)) return "waiting";
  if (hasLabel(issue, LABELS.review)) return "review";
  return undefined;
}

/** A ticket's real state. `underReview` says that someone's open pull request will close it. */
export function ticketState(issue: Issue, underReview: boolean): State {
  if (issue.state === "closed") return "done";
  return ashState(issue) ?? (underReview ? "review" : "not_started");
}

/**
 * An epic is in progress once any of its tickets has started, and done when
 * all of them are, or when a person closes it. `undefined` stands for a ticket
 * Ash can't read, which might not be done.
 */
export function epicState(
  epic: Issue,
  tickets: readonly (State | "in_progress" | undefined)[],
): "not_started" | "in_progress" | "done" {
  if (epic.state === "closed") return "done";
  if (tickets.length && tickets.every((s) => s === "done")) return "done";
  return tickets.some((s) => s !== undefined && s !== "not_started")
    ? "in_progress"
    : "not_started";
}

/** The tickets that open pull requests will close: Ash's, and any that say so in the usual words. */
export function ticketsUnderReview(
  pulls: readonly PullRequest[],
  tracker: Tracker,
  sites?: Sites,
): Set<string> {
  const keys = new Set<string>();
  for (const pull of pulls) {
    const own = ticketOfPull(pull);
    if (own !== undefined) keys.add(keyOf({ tracker: tracker.name, number: own }));
    const said = (pull.body ?? "").matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+/gi);
    for (const m of said) {
      const id = ticketIn((pull.body ?? "").slice(m.index + m[0].length), tracker, sites);
      if (id) keys.add(keyOf(id));
    }
  }
  return keys;
}

/** Column names for a state, as a project's config gives them: the first is where cards go. */
export type Columns = { readonly [S in State | "in_progress"]?: readonly string[] | undefined };

/** What boards usually call their columns. */
const USUAL: Record<"not_started" | "in_progress" | "review" | "done", readonly string[]> = {
  not_started: ["Todo", "To do", "Not started", "Backlog", "Ready", "New"],
  in_progress: ["In progress", "Doing", "Started", "Active"],
  review: ["In review", "Review"],
  done: ["Done", "Complete", "Completed", "Closed"],
};

const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * For each state, the board's columns that show it. The first is where Ash
 * puts a card, and a card already in one of the others stays there.
 */
export function matchColumns(
  chosen: Columns,
  board: readonly string[],
): Record<State | "in_progress", readonly string[]> {
  const on = (names: readonly string[]): string[] =>
    names.flatMap((n) => board.find((c) => same(c, n)) ?? []);
  const has = `It has ${board.length ? board.map((c) => `"${c}"`).join(", ") : "none"}`;
  const missing = Object.values(chosen).flatMap((names) =>
    (names ?? []).filter((n) => !on([n]).length),
  );
  if (missing.length) {
    throw new BoardError(
      `board.columns names ${missing.map((n) => `"${n}"`).join(", ")}, which the board has no column for. ${has}`,
    );
  }
  const find = (state: "not_started" | "in_progress" | "done"): string[] => {
    const found = on(chosen[state] ?? USUAL[state]);
    if (!found.length) {
      throw new BoardError(
        `Ash can't tell which column is for tickets that are ${STATE_NAMES[state]}. ${has}. Set board.columns.${state} in .ash/config.yml`,
      );
    }
    return found;
  };
  const inProgress = find("in_progress");
  const middle = (state: State): string[] => on(chosen[state] ?? []);
  const or = (names: string[], fallback: string[]): string[] => (names.length ? names : fallback);
  return {
    not_started: find("not_started"),
    in_progress: inProgress,
    planning: or(middle("planning"), inProgress),
    building: or(middle("building"), inProgress),
    waiting: or(middle("waiting"), inProgress),
    // A review column is used without being asked, unless the project chose where work in progress goes.
    review: or(
      chosen.review || chosen.in_progress ? middle("review") : on(USUAL.review),
      inProgress,
    ),
    done: find("done"),
  };
}
