/** How much of one of a subscription's usage limits is spent, as an agent last reported it. */
export interface UsageLimit {
  /** The agent's own name for it, such as `five_hour` or `seven_day`. */
  readonly name: string;
  /** The share spent, from 0 to 1. */
  readonly used: number;
  /** The service is refusing requests because of this limit. */
  readonly exhausted: boolean;
  /** When it starts again from nothing, as an ISO time. */
  readonly resetsAt: string;
}

/** What one call of an agent used. */
export interface AgentUsage {
  /** What the call would cost at API prices, if the agent says. A subscription isn't charged it. */
  readonly costUsd: number | null;
  readonly limits: readonly UsageLimit[];
}

export const isWeekly = (l: Pick<UsageLimit, "name">): boolean => l.name.startsWith("seven_day");

/** A limit's name for people: "weekly", "weekly opus", "5-hour". */
export function limitName(name: string): string {
  return name
    .replace(/^seven_day/, "weekly")
    .replace(/^five_hour$/, "5-hour")
    .replace(/_/g, " ");
}

/** Rounded down, so 99.6% never reads as spent. */
export const percent = (used: number): string => `${String(Math.floor(used * 100 + 1e-9))}%`;

/** One line for people: "weekly 43%, 5-hour 12%". */
export const describeLimits = (limits: readonly UsageLimit[]): string =>
  limits.map((l) => `${limitName(l.name)} ${percent(l.used)}`).join(", ");
