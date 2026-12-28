import { isWeekly, limitName, percent, type UsageLimit } from "../agents/usage.js";

export interface Pause {
  until: Date;
  why: string;
}

/**
 * Whether to hold new tickets back, and until when. A weekly limit pauses them
 * once `pauseAt` (0 to 1) of it is spent, which leaves room for running tickets
 * to finish. Any limit pauses them once it is used up, because a ticket started
 * then would only fail. A reading stops counting when its limit resets.
 */
export function pauseFor(
  limits: readonly UsageLimit[],
  pauseAt: number,
  now: Date,
): Pause | undefined {
  const blocking = limits
    .filter((l) => new Date(l.resetsAt) > now)
    .filter((l) => l.exhausted || l.used >= 1 || (isWeekly(l) && l.used >= pauseAt))
    .sort((a, b) => b.resetsAt.localeCompare(a.resetsAt));
  const last = blocking[0];
  if (!last) return undefined;
  const why = last.exhausted
    ? `the ${limitName(last.name)} usage limit is used up`
    : `${percent(last.used)} of the ${limitName(last.name)} usage limit is spent`;
  return { until: new Date(last.resetsAt), why };
}

/** Reads `--pause-at`: a percentage from 1 to 100, or `off`. Undefined means off. */
export function parsePauseAt(text: string): number | undefined {
  if (text === "off") return undefined;
  const n = Number(text.replace(/%$/, ""));
  if (!(n >= 1 && n <= 100)) throw new Error("--pause-at must be from 1 to 100, or off");
  return n / 100;
}

/** A time for people, in this machine's time zone. */
export const clock = (at: Date): string =>
  at.toLocaleString("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  });
