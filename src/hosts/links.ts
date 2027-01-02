/**
 * How tickets in different places point at each other. A tracker's own links
 * come first: blocked by, and sub-issues. Where it has none, because it is
 * GitLab's free tier or the two tickets are in different trackers, Ash reads
 * the same thing from the ticket's description:
 *
 *     Part of acme/shop-web#3
 *
 *     ## Blocked by
 *
 *     - acme/shop-api#12
 *
 * and an epic lists its own under `## Tickets`.
 */
import { azureProject } from "../azure/address.js";
import type { Issue, Tracker } from "./types.js";

/** A ticket, wherever it is. */
export interface TicketId {
  /** Its tracker, as `Tracker.name` gives it: `owner/name`, `gitlab:group/name`, `linear:TEAM`, `jira:PROJECT` or `azure:organisation/project`. */
  tracker: string;
  number: number;
}

/** The addresses Ash signs in to, which tell its own trackers' tickets from others'. */
export interface Sites {
  /** The GitLab instance, such as https://gitlab.com. */
  gitlabUrl?: string;
  /** The Jira site, such as https://acme.atlassian.net, if Ash has one. */
  jiraUrl?: string | undefined;
}

/** Reaches trackers other than the project's own. */
export interface Elsewhere extends Sites {
  /** Signs in to a tracker by its name. Throws a reason a person can act on. */
  open(tracker: string): Promise<Tracker>;
}

/** Trackers that name their tickets `KEY-12`. */
const KEYED = /^(linear|jira):(.+)$/i;
const isKeyed = (home: Tracker): boolean => home.kind === "linear" || home.kind === "jira";
/** Whether `TASK-12` is one of the tickets in a folder of files. */
const isIn = (home: Tracker, prefix: string): boolean =>
  home.kind === "files" && home.ticketName(1).toLowerCase() === `${prefix}-1`.toLowerCase();

const within = (url: string, site: string): string | undefined => {
  const base = `${site.replace(/\/+$/, "")}/`;
  return url.toLowerCase().startsWith(base.toLowerCase()) ? url.slice(base.length) : undefined;
};

/** The same ticket always has the same key, however its project's name was typed. */
export const keyOf = (t: TicketId): string => `${t.tracker}#${String(t.number)}`.toLowerCase();

export const sameTracker = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** The full identity of a ticket that a tracker returned. */
export const idOf = (from: Tracker, issue: Issue): TicketId => ({
  tracker: issue.tracker ?? from.name,
  number: issue.number,
});

/** How a ticket reads to someone looking at `from`: `#12`, `acme/shop-api#12` or `OPS-12`. */
export function nameFrom(from: Tracker, t: TicketId): string {
  if (sameTracker(from.name, t.tracker)) return from.ticketName(t.number);
  const key = KEYED.exec(t.tracker)?.[2];
  if (key) return `${key.toUpperCase()}-${String(t.number)}`;
  const own = from.kind === "gitlab" ? t.tracker.replace(/^gitlab:/i, "") : t.tracker;
  return `${own}#${String(t.number)}`;
}

const inAzure = (path = ""): string | undefined => {
  const project = azureProject(path);
  return project && `azure:${project}`;
};

const PATH = String.raw`[\w.-]+(?:\/[\w.-]+)+`;
/** Each way to write a ticket, at the start of some text. */
const SHAPES: readonly [
  RegExp,
  (m: RegExpExecArray, home: Tracker, sites: Sites) => string | undefined,
][] = [
  [/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)[^\s)>\]]*/i, (m) => m[1]],
  [
    /^https:\/\/linear\.app\/[^/\s]+\/issue\/([a-z][a-z0-9_]*)-(\d+)[^\s)>\]]*/i,
    (m) => `linear:${(m[1] ?? "").toUpperCase()}`,
  ],
  [
    /^(https?:\/\/[^\s)>\]]+?)\/-\/(?:issues|work_items)\/(\d+)[^\s)>\]]*/i,
    (m, _home, { gitlabUrl = "https://gitlab.com" }) => {
      const url = m[1] ?? "";
      const path = within(url, gitlabUrl);
      // Another instance's name stays an address, which nothing can sign in to.
      return path === undefined ? url : `gitlab:${path}`;
    },
  ],
  [
    /^(https?:\/\/[^\s)>\]]+?\/browse\/[a-z][a-z0-9_]*)-(\d+)[^\s)>\]]*/i,
    (m, _home, { jiraUrl }) => {
      const url = m[1] ?? "";
      const path = jiraUrl && within(url, `${jiraUrl}/browse`);
      return path ? `jira:${path.toUpperCase()}` : url;
    },
  ],
  [
    /^https:\/\/dev\.azure\.com\/([^/\s)>\]]+\/[^/\s)>\]]+)\/_workitems\/edit\/(\d+)[^\s)>\]]*/i,
    (m) => inAzure(m[1]),
  ],
  [
    /^https:\/\/([\w-]+\.visualstudio\.com\/(?:DefaultCollection\/)?[^/\s)>\]]+)\/_workitems\/edit\/(\d+)[^\s)>\]]*/i,
    (m) => inAzure(m[1]?.replace(/\.visualstudio\.com(\/DefaultCollection(?=\/))?/i, "")),
  ],
  // With a repository's name or without: work items belong to the project.
  [/^azure:([^/\s#@]+\/[^/\s#@]+)(?:\/[^/\s#@]+)?#(\d+)\b/i, (m) => inAzure(m[1])],
  // How GitHub, where Azure Boards is connected to it, names a work item.
  [/^AB(#)(\d+)\b/i, (_m, home) => (home.kind === "azure" ? home.name : undefined)],
  [
    /^((?:linear|jira):[a-z][a-z0-9_]*)-(\d+)\b/i,
    (m) =>
      (m[1] ?? "").replace(
        KEYED,
        (_all, kind: string, key: string) => `${kind.toLowerCase()}:${key.toUpperCase()}`,
      ),
  ],
  [new RegExp(String.raw`^gitlab:(${PATH})#(\d+)\b`, "i"), (m) => `gitlab:${m[1] ?? ""}`],
  [new RegExp(String.raw`^github:(${PATH})#(\d+)\b`, "i"), (m) => m[1]],
  [
    new RegExp(String.raw`^(${PATH})#(\d+)\b`),
    // As the tracker itself reads it: GitLab links group/name#12 to GitLab.
    (m, home) => (home.kind === "gitlab" ? `gitlab:${m[1] ?? ""}` : m[1]),
  ],
  [/^()#(\d+)\b/, (_m, home) => (isKeyed(home) || home.kind === "files" ? undefined : home.name)],
  [
    /^([a-z][a-z0-9_]*)-(\d+)\b/i,
    (m, home) =>
      isIn(home, m[1] ?? "")
        ? home.name
        : isKeyed(home)
          ? `${home.kind}:${(m[1] ?? "").toUpperCase()}`
          : undefined,
  ],
];

/** How to write a ticket in another's description: short where the tracker links it, else its address. */
export function refFrom(from: Tracker, t: TicketId, url: string): string {
  const kind = /^(linear|jira|gitlab|azure):/i.exec(t.tracker)?.[1]?.toLowerCase() ?? "github";
  // Azure DevOps has no short way to write a work item of another project.
  if (kind === "azure" && !sameTracker(from.name, t.tracker)) return url;
  return kind === from.kind ? nameFrom(from, t) : url;
}

/** The ticket some text names first, if it starts with one. */
export const ticketIn = (text: string, home: Tracker, sites: Sites = {}): TicketId | undefined =>
  ticketsAtStart(text.trim(), home, sites)[0];

/** The tickets some text starts with: one, or several with commas or "and" between them. */
function ticketsAtStart(text: string, home: Tracker, sites: Sites): TicketId[] {
  const found: TicketId[] = [];
  let rest = text;
  for (;;) {
    // Links read [#12](https://…) in Markdown, and an address can be in <>. The address says the most.
    rest = rest.replace(/^\[[^\]]*\]\((?=https?:)/, "").replace(/^[\s[<`*_]+/, "");
    let next: TicketId | undefined;
    for (const [shape, trackerOf] of SHAPES) {
      const m = shape.exec(rest);
      if (!m) continue;
      const tracker = trackerOf(m, home, sites);
      if (!tracker) continue;
      next = { tracker, number: Number(m[2]) };
      rest = rest.slice(m[0].length);
      break;
    }
    if (!next) return found;
    found.push(next);
    const more = /^[\])>`*_]*\s*(?:,\s*(?:and\s+)?|and\s+|&\s*)/i.exec(rest);
    if (!more) return found;
    rest = rest.slice(more[0].length);
  }
}

export interface WrittenLinks {
  blockedBy: TicketId[];
  tickets: TicketId[];
  partOf?: TicketId;
}

/** The links written in a ticket's description. Lines that don't start with a ticket are ignored. */
export function readLinks(body: string | null, home: Tracker, sites: Sites = {}): WrittenLinks {
  const links: WrittenLinks = { blockedBy: [], tickets: [] };
  const text = (body ?? "").replace(/<!--[\s\S]*?-->/g, "").replace(/\r/g, "");
  let section: TicketId[] | undefined;
  let fence: string | undefined;
  for (const line of text.split("\n")) {
    const mark = /^\s*(```|~~~)/.exec(line)?.[1];
    if (mark) fence = fence === undefined ? mark : fence === mark ? undefined : fence;
    if (mark || fence) continue;
    const heading = /^#{1,6}\s+(.+?)[\s#:]*$/.exec(line)?.[1]?.toLowerCase();
    if (heading !== undefined) {
      section =
        heading === "blocked by"
          ? links.blockedBy
          : heading === "tickets"
            ? links.tickets
            : undefined;
      continue;
    }
    const part = /^\s*part of:?\s+(.+)$/i.exec(line)?.[1];
    const epic = part ? ticketsAtStart(part, home, sites)[0] : undefined;
    if (epic) links.partOf ??= epic;
    if (!section) continue;
    const item = line.replace(/^\s*(?:[-*+]|\d+[.)])?\s*(?:\\?\[[ xX]?\\?\]\s+)?/, "");
    section.push(...ticketsAtStart(item, home, sites));
  }
  return links;
}

/** Something a ticket waits for. */
export interface Blocker {
  id: TicketId;
  /** How it reads from the ticket that waits. */
  name: string;
  state: "open" | "closed" | "unknown";
  /** Why its state is unknown. */
  why?: string;
}

const reason = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Reads a ticket in any tracker, with the tracker it is in. */
export async function readTicket(
  from: Tracker,
  id: TicketId,
  elsewhere?: Elsewhere,
): Promise<{ tracker: Tracker; issue: Issue }> {
  const tracker = await trackerOf(from, id.tracker, elsewhere);
  return { tracker, issue: await tracker.getIssue(id.number) };
}

export async function trackerOf(
  from: Tracker,
  name: string,
  elsewhere?: Elsewhere,
): Promise<Tracker> {
  if (sameTracker(from.name, name)) return from;
  if (!elsewhere) throw new Error(`Ash isn't signed in to ${name}`);
  return elsewhere.open(name);
}

/** Every ticket this one waits for: the tracker's own links, then those written in its description. */
export async function blockersOf(
  tracker: Tracker,
  issue: Issue,
  elsewhere?: Elsewhere,
): Promise<Blocker[]> {
  const native = await tracker.blockedBy(issue.number);
  const seen = new Set([keyOf({ tracker: tracker.name, number: issue.number })]);
  const blockers: Blocker[] = [];
  for (const b of native) {
    const id = idOf(tracker, b);
    if (seen.has(keyOf(id))) continue;
    seen.add(keyOf(id));
    blockers.push({ id, name: nameFrom(tracker, id), state: b.state });
  }
  // GitHub counts blockers in repositories the token can't see, but doesn't list them.
  const counts = issue.issue_dependencies_summary;
  if (
    counts &&
    counts.total_blocked_by > native.length &&
    counts.blocked_by > native.filter((b) => b.state === "open").length
  ) {
    blockers.push({
      id: { tracker: tracker.name, number: 0 },
      name: "a ticket in a repository Ash can't see",
      state: "unknown",
      why: "give Ash's sign-in access to it, or remove the link",
    });
  }
  for (const id of readLinks(issue.body, tracker, elsewhere).blockedBy) {
    if (seen.has(keyOf(id))) continue;
    seen.add(keyOf(id));
    const name = nameFrom(tracker, id);
    try {
      const { state } = (await readTicket(tracker, id, elsewhere)).issue;
      blockers.push({ id, name, state });
    } catch (err) {
      blockers.push({ id, name, state: "unknown", why: reason(err) });
    }
  }
  return blockers;
}

/** Why a ticket has to wait for others, or undefined if it needn't. */
export function whyWaiting(blockers: readonly Blocker[]): string | undefined {
  const open = blockers.filter((b) => b.state === "open").map((b) => b.name);
  const unknown = blockers.filter((b) => b.state === "unknown");
  const reasons = [
    ...(open.length ? [`blocked by ${open.join(", ")}`] : []),
    ...unknown.map((b) => `can't tell whether ${b.name} is done: ${b.why ?? "it can't be read"}`),
  ];
  return reasons.length ? reasons.join("; ") : undefined;
}

/** One of an epic's tickets, or why it can't be read. */
export type Child =
  { id: TicketId; tracker: Tracker; issue: Issue; why?: undefined } | { id: TicketId; why: string };

/** An epic's tickets in every repository: its sub-issues, then those listed under `## Tickets`. */
export async function ticketsOf(
  tracker: Tracker,
  epic: Issue,
  elsewhere?: Elsewhere,
): Promise<Child[]> {
  const children: Child[] = [];
  const seen = new Set([keyOf({ tracker: tracker.name, number: epic.number })]);
  const add = async (id: TicketId, read: () => Promise<Issue>): Promise<void> => {
    if (seen.has(keyOf(id))) return;
    seen.add(keyOf(id));
    try {
      const own = await trackerOf(tracker, id.tracker, elsewhere);
      const issue = await read();
      children.push({ id, tracker: own, issue });
    } catch (err) {
      children.push({ id, why: reason(err) });
    }
  };
  for (const issue of await tracker.subIssues(epic.number)) {
    await add(idOf(tracker, issue), () => Promise.resolve(issue));
  }
  for (const id of readLinks(epic.body, tracker, elsewhere).tickets) {
    await add(id, async () => (await readTicket(tracker, id, elsewhere)).issue);
  }
  return children;
}

/** The epic a ticket is part of, wherever that is: by the tracker's own link, else a written one. */
export async function epicOf(
  tracker: Tracker,
  issue: Issue,
  elsewhere?: Elsewhere,
): Promise<{ tracker: Tracker; issue: Issue } | undefined> {
  const parent = await tracker.parentIssue(issue.number);
  if (parent) {
    const { tracker: name } = idOf(tracker, parent);
    return {
      tracker: await trackerOf(tracker, name, elsewhere),
      issue: parent,
    };
  }
  const id = readLinks(issue.body, tracker, elsewhere).partOf;
  return id && readTicket(tracker, id, elsewhere);
}
