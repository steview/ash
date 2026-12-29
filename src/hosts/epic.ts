import { deriveStatus, type Ticket, type Tree } from "../tree/graph.js";
import { renderEpicSection, withEpicSection } from "../tree/render.js";
import { LABELS } from "./labels.js";
import { blockersOf, keyOf, nameFrom, ticketsOf, type Elsewhere } from "./links.js";
import type { Issue, Tracker } from "./types.js";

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
      url: issue.html_url,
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
  const body = withEpicSection(epic.body ?? "", renderEpicSection(tree));
  if (body !== epic.body) await tracker.setBody(epicNumber, body);
  return tree;
}
