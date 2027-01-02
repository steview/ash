import { deriveStatus, type Ticket, type Tree } from "../tree/graph.js";
import { renderEpicSection, withEpicSection, withoutEpicSection } from "../tree/render.js";
import { LABELS } from "./labels.js";
import {
  blockersOf,
  epicOf,
  keyOf,
  nameFrom,
  sameTracker,
  ticketsOf,
  type Elsewhere,
} from "./links.js";
import { whyNotReleased } from "./trust.js";
import { webAddress, type Issue, type Tracker } from "./types.js";

const hasLabel = (issue: Issue, name: string): boolean => issue.labels.some((l) => l.name === name);

/** Reads an epic's tickets, in every repository they are in, and what blocks them into a tree. */
export async function loadEpicTree(
  tracker: Tracker,
  epicNumber: number,
  elsewhere?: Elsewhere,
): Promise<Tree> {
  const epic = await tracker.getIssue(epicNumber);
  const children = await ticketsOf(tracker, epic, elsewhere);
  const inEpic = new Set(children.map((c) => keyOf(c.id)));

  const tickets: Ticket[] = [];
  for (const child of children) {
    const key = nameFrom(tracker, child.id);
    if (child.why !== undefined) {
      tickets.push({ key, title: "(Ash can't read it)", blockedBy: [], status: "blocked" });
      continue;
    }
    const { issue } = child;
    const blockers = await blockersOf(child.tracker, issue, elsewhere);
    tickets.push({
      key,
      title: issue.title,
      ...(webAddress(issue.html_url) ? { url: issue.html_url } : {}),
      // Only links inside the epic are drawn; blockers elsewhere still count towards status.
      blockedBy: blockers
        .filter((b) => inEpic.has(keyOf(b.id)))
        .map((b) => nameFrom(tracker, b.id)),
      status: deriveStatus({
        closed: issue.state === "closed",
        running: hasLabel(issue, LABELS.running),
        inReview: hasLabel(issue, LABELS.review),
        openBlockers: blockers.filter((b) => b.state !== "closed").length,
      }),
    });
  }
  return {
    epic: { key: tracker.ticketName(epic.number), title: epic.title, url: epic.html_url },
    tickets,
  };
}

/** Rewrites the dependency-tree section of an epic's description. Returns the tree drawn. */
export async function refreshEpicTree(
  tracker: Tracker,
  epicNumber: number,
  elsewhere?: Elsewhere,
): Promise<Tree> {
  const tree = await loadEpicTree(tracker, epicNumber, elsewhere);
  const epic = await tracker.getIssue(epicNumber);
  // These show a diagram only as its source, so they get the tree as text.
  const drawn = tracker.kind !== "jira" && tracker.kind !== "azure";
  const body = withEpicSection(epic.body ?? "", renderEpicSection(tree, drawn));
  if (body !== epic.body) await tracker.setBody(epicNumber, body);
  return tree;
}

/**
 * The epic a ticket is part of, for the agents that work on it, or undefined
 * if there is none or Ash can't trust its text. As with tickets, someone who
 * can write to the epic's project must have written it. An epic elsewhere can
 * be anyone's, and can change after a person released the ticket. So its
 * authors must be able to write to the ticket's project too, or, where the two
 * can't be compared, Ash's own sign-in must be able to write to the epic's.
 */
export async function epicText(
  tracker: Tracker,
  issue: Issue,
  elsewhere: Elsewhere | undefined,
  log: (line: string) => void,
): Promise<string | undefined> {
  try {
    const epic = await epicOf(tracker, issue, elsewhere);
    if (!epic) return undefined;
    const name = nameFrom(tracker, { tracker: epic.tracker.name, number: epic.issue.number });
    const history = await epic.tracker.history(epic.issue.number);
    let why = whyNotReleased(history, false);
    if (!why && !sameTracker(tracker.name, epic.tracker.name)) {
      if (tracker.trusts && tracker.kind === epic.tracker.kind) {
        for (const { by } of history.written) {
          if (!(await tracker.trusts(by)))
            why = `${by} wrote it and can't write to ${tracker.name}`;
        }
      } else if (epic.tracker.ours && !(await epic.tracker.ours())) {
        why = `Ash's sign-in can't write to ${epic.tracker.name}, so it may be a stranger's`;
      }
    }
    if (why) {
      log(`Leaving out the epic ${name}: ${why}`);
      return undefined;
    }
    const body = withoutEpicSection(epic.issue.body ?? "").trim();
    return body ? `# ${name} ${epic.issue.title}\n\n${body}\n` : undefined;
  } catch (err) {
    log(`Could not read the ticket's epic: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}
