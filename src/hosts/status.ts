/**
 * A ticket's own status in its tracker, such as In progress: where people look
 * first. Ash's labels say what Ash is doing and steer the workflow. The status
 * only shows it, so trouble with one never holds up a run.
 */
import type { Tracker } from "./types.js";

export interface Status {
  id: string;
  name: string;
  /** Before anyone starts, while it is worked on, or when it is closed. */
  stage: "before" | "started" | "closed";
}

/** The status a ticket has, and those it can move to. */
export interface TicketStatus {
  now?: Status | undefined;
  /** In the tracker's own order. */
  choices: readonly Status[];
  move(to: Status): Promise<void>;
}

/** What a project calls its statuses, when Ash shouldn't choose: `false` leaves them all alone. */
export type StatusNames =
  false | { readonly in_progress?: string | undefined; readonly review?: string | undefined };

/** `reopened` is for a ticket whose pull request was closed without being merged. */
export type Showing = "in_progress" | "review" | "reopened";

const WORKING = ["In progress", "Doing", "In development", "In dev", "Started", "Active"];
const REVIEWING = [
  "In review",
  "Review",
  "Code review",
  "In code review",
  "Under review",
  "Ready for review",
];
/** Under way, but not being worked on. */
const NOT_WORKING = /review|blocked|hold|wait/i;

const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/** The status a ticket should move to, if it isn't there already, or why there is none. */
export function nextStatus(
  { now, choices }: Pick<TicketStatus, "now" | "choices">,
  step: Showing,
  names: Exclude<StatusNames, false> = {},
): { to?: Status; why?: string } {
  // Closing and reopening are for people, and for merges.
  if (now?.stage === "closed") return {};
  const isReview = (s: Status): boolean =>
    names.review ? same(s.name, names.review) : REVIEWING.some((n) => same(n, s.name));
  if (step === "reopened" && !(now && isReview(now))) return {};

  const open = choices.filter((s) => s.stage !== "closed");
  const usual = (all: readonly string[]): Status | undefined =>
    all.flatMap((n) => open.find((s) => s.stage === "started" && same(s.name, n)) ?? [])[0];
  const wanted = step === "review" ? names.review : names.in_progress;
  if (wanted) {
    if (now && same(now.name, wanted)) return {};
    const to = open.find((s) => same(s.name, wanted));
    return to ? { to } : { why: `there is no open status "${wanted}" it can move to` };
  }
  if (step === "review") {
    // Not every team has one, and work in progress is true enough.
    const to = now && isReview(now) ? undefined : usual(REVIEWING);
    return to ? { to } : {};
  }
  // Someone may have chosen a finer one, such as In development.
  if (now?.stage === "started" && !isReview(now)) return {};
  const to = usual(WORKING) ?? open.find((s) => s.stage === "started" && !NOT_WORKING.test(s.name));
  return to ? { to } : { why: "there is no status for work in progress it can move to" };
}

/** Moves a ticket to the status that shows where its work is, and says whether it did. Never throws. */
export async function showStep(
  tracker: Tracker,
  n: number,
  step: Showing,
  names: StatusNames | undefined,
  log: (line: string) => void,
): Promise<boolean> {
  if (names === false) return false;
  const name = tracker.ticketName(n);
  try {
    const status = await tracker.status(n);
    if (!status) return false;
    const { to, why } = nextStatus(status, step, names);
    if (why) log(`${name} stays in ${status.now ? `"${status.now.name}"` : "no status"}: ${why}`);
    if (!to) return false;
    await status.move(to);
    log(`Moved ${name} to "${to.name}"`);
    return true;
  } catch (err) {
    log(
      `Could not update the status of ${name}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

/** How long after a ticket goes to review Ash looks at it again, in milliseconds, one after the other. */
const LOOK_AGAIN_MS = [5_000, 10_000, 15_000];

/**
 * Trackers that link pull requests from another service, such as Linear, can
 * have a rule that moves a ticket to In progress when one opens. It runs a few
 * seconds after Ash's own change, so Ash looks again and puts the ticket back
 * once. After that, the tracker and its people decide.
 */
export async function keepInReview(
  tracker: Tracker,
  n: number,
  names: StatusNames | undefined,
  log: (line: string) => void,
  waits: readonly number[] = LOOK_AGAIN_MS,
): Promise<void> {
  for (const ms of waits) {
    await new Promise((r) => setTimeout(r, ms));
    if (await showStep(tracker, n, "review", names, log)) return;
  }
}
