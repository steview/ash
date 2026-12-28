/**
 * Who Ash listens to. Its agents only get words from people who can write to
 * the project, and only work on tickets such a person released. Each host
 * says who can write; the decisions made from that are here.
 */
import { LABELS } from "./labels.js";

/** Something done to a ticket: when, by whom, and whether they can write to the project. */
export interface Act {
  at: string;
  by: string;
  canWrite: boolean;
}

/** What Ash needs to know about a ticket before it works from its text. */
export interface TicketHistory {
  /** Each time `ash:go` was added. */
  released: Act[];
  /** Who last wrote the title and the description as they stand, and when. */
  written: Act[];
}

const time = (a: Act): number => Date.parse(a.at);

/**
 * Why Ash shouldn't work from a ticket yet, or undefined if it can. Someone
 * who can write to the project vouches for the ticket's text by writing it, or
 * by adding `ash:go` after it was written.
 */
export function whyNotReleased(history: TicketHistory, labelledGo: boolean): string | undefined {
  const released = [...history.released].sort((a, b) => time(a) - time(b));
  const last = released.at(-1);
  if (labelledGo && !last) return `it can't tell yet who added ${LABELS.go}`;
  if (labelledGo && last && !last.canWrite) {
    return `${last.by} added ${LABELS.go}, but can't write to the project`;
  }
  const vouched = released.filter((a) => a.canWrite).at(-1);
  const unread = history.written.find((w) => !w.canWrite && !(vouched && time(w) < time(vouched)));
  if (!unread) return undefined;
  return `${unread.by}, who can't write to the project, wrote or changed it since it was last released: read it, then add ${LABELS.go} again`;
}

/** Answers who can write, and remembers each answer for a few minutes. */
export class WriteAccess {
  private readonly known = new Map<string, { until: number; answer: Promise<boolean> }>();

  constructor(
    private readonly ask: (who: string) => Promise<boolean>,
    private readonly now: () => number = Date.now,
    private readonly keepMs = 5 * 60_000,
  ) {}

  has(who: string): Promise<boolean> {
    const known = this.known.get(who);
    if (known && known.until > this.now()) return known.answer;
    const answer = this.ask(who);
    this.known.set(who, { until: this.now() + this.keepMs, answer });
    // A question that failed is asked again, never remembered as an answer.
    answer.catch(() => this.known.delete(who));
    return answer;
  }
}

/** Asks once and keeps the answer, unless asking failed. */
export function once<T>(ask: () => Promise<T>): () => Promise<T> {
  let answer: Promise<T> | undefined;
  return () => {
    answer ??= ask().catch((err: unknown) => {
      answer = undefined;
      throw err;
    });
    return answer;
  };
}

/** Keeps what people who can write said, and logs who else spoke, without their words. */
export async function onlyWriters<T>(
  items: readonly T[],
  who: (item: T) => { name: string; canWrite: boolean | Promise<boolean> },
  where: string,
  log: (line: string) => void,
): Promise<T[]> {
  const kept: T[] = [];
  const others = new Set<string>();
  for (const item of items) {
    const { name, canWrite } = who(item);
    if (await canWrite) kept.push(item);
    else others.add(name);
  }
  const left = items.length - kept.length;
  if (left) {
    log(
      `${where}: left out ${String(left)} ${left === 1 ? "comment" : "comments"} from people who can't write to the project: ${[...others].join(", ")}`,
    );
  }
  return kept;
}
