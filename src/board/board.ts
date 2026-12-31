/**
 * A project board, such as a GitHub Project: columns, with a card in one of
 * them for each ticket. Which tickets belong on it and which column each goes
 * in is decided in `rules.ts` and `sync.ts`, which know nothing about any one
 * tool. A tool's adapter only reads the board and makes the changes.
 */
import type { Issue, Tracker } from "../hosts/types.js";

/** A ticket on the board. */
export interface Card {
  id: string;
  /** Unset when the card is in no column yet. */
  column?: string;
  /** Someone put it away. Ash leaves it there. */
  archived?: boolean;
}

export interface Board {
  /** How a person names it, such as `the board "Roadmap"`. */
  readonly name: string;
  /** Reads the columns and every card again. Throws a reason a person can act on. */
  read(): Promise<BoardState>;
  /** Why tickets from a tracker can't go on this board, or undefined if they can. */
  whyNotFrom(tracker: Tracker): string | undefined;
  /** Why this tool can't show epics. Unset if it can. */
  readonly noEpics?: string;
  add(ticket: Issue): Promise<Card>;
  move(card: Card, column: string): Promise<void>;
}

export interface BoardState {
  /** In the board's own order. */
  columns: readonly string[];
  /** Why Ash's sign-in can't change the board. Unset if it can. */
  readOnly?: string;
  find(ticket: Issue): Card | undefined;
}

/** What went wrong with a board, and what a person can do about it. */
export class BoardError extends Error {
  override name = "BoardError";
}
