import type { Issue } from "./types.js";

/** Which of several projects that keep their tickets in one place a tracker is for. */
export interface Sharing {
  /** This project's code, such as `acme/shop-api`: also the label its tickets carry. */
  project: string;
  /** Every project that shares the place, this one included. */
  all: readonly string[];
}

/** The project a ticket's labels name, if they name exactly one. */
function projectOf(issue: Issue, sharing: Sharing): string | undefined {
  const names = new Set(issue.labels.map((l) => l.name.toLowerCase()));
  const named = sharing.all.filter((p) => names.has(p.toLowerCase()));
  return named.length === 1 ? named[0] : undefined;
}

/** A ticket that names no project is left to the first, which says so. */
export function isOurs(issue: Issue, sharing: Sharing | undefined): boolean {
  if (!sharing) return true;
  return (projectOf(issue, sharing) ?? sharing.all[0]) === sharing.project;
}

export function whyNotOurs(
  issue: Issue,
  sharing: Sharing | undefined,
  tracker: string,
): string | undefined {
  if (!sharing || projectOf(issue, sharing)) return undefined;
  return `${tracker} holds tickets for several repositories: label it with one of ${sharing.all.join(", ")}`;
}
