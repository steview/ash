/**
 * Everything a run creates is named from its ticket, by these functions only:
 * the branch, containers, network, volumes and folders.
 */

export interface TicketRef {
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
  /** What branch and run names use for the ticket, such as `ash-12` for Linear. Default its number. */
  readonly key?: string;
}

const clean = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

/** A short, readable slug from a ticket title: at most 40 characters, cut at a word. */
export function slug(title: string, max = 40): string {
  const s = clean(title);
  if (s.length <= max) return s;
  const cut = s.slice(0, max + 1);
  const lastDash = cut.lastIndexOf("-");
  return (lastDash > 10 ? cut.slice(0, lastDash) : s.slice(0, max)).replace(/-+$/, "");
}

/** What names a run that learns from a pull request, so it can't clash with a ticket's. */
export const learnKey = (pull: number): string => `learn-${String(pull)}`;

/** The run's id, used for container, network and folder names: `owner-repo-12`. */
export function runId(t: TicketRef): string {
  return `${clean(t.owner)}-${clean(t.repo)}-${clean(t.key ?? String(t.number))}`;
}

/** The branch a run works on: `ash/12-add-serving-sizes`. */
export function branchName(t: TicketRef, title: string): string {
  const s = slug(title);
  const key = t.key ?? String(t.number);
  return s ? `ash/${key}-${s}` : `ash/${key}`;
}

export const names = {
  network: (t: TicketRef) => `ash-${runId(t)}`,
  worker: (t: TicketRef) => `ash-${runId(t)}-worker`,
  egress: (t: TicketRef) => `ash-${runId(t)}-egress`,
  service: (t: TicketRef, service: string) => `ash-${runId(t)}-${clean(service)}`,
  stackImage: (repo: string, hash: string) => `ash-stack-${clean(repo)}:${hash.slice(0, 12)}`,
  workerImage: (repo: string, hash: string) => `ash-worker-${clean(repo)}:${hash.slice(0, 12)}`,
  cacheVolume: (repo: string, path: string) => `ash-cache-${clean(repo)}-${clean(path)}`,
};
