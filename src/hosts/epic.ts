import { deriveStatus, type Ticket, type Tree } from "../tree/graph.js";
import { renderEpicSection, withEpicSection } from "../tree/render.js";
import { LABELS } from "./labels.js";
import type { Issue, Tracker } from "./types.js";

const hasLabel = (issue: Issue, name: string): boolean => issue.labels.some((l) => l.name === name);

/** Reads an epic's sub-issues and their "blocked by" links into a tree. */
export async function loadEpicTree(tracker: Tracker, epicNumber: number): Promise<Tree> {
  const epic = await tracker.getIssue(epicNumber);
  const children = await tracker.subIssues(epicNumber);
  const keyOf = (i: Issue): string => tracker.ticketName(i.number);
  const inEpic = new Set(children.map(keyOf));

  const tickets: Ticket[] = [];
  for (const child of children) {
    const blockers = await tracker.blockedBy(child.number);
    tickets.push({
      key: keyOf(child),
      title: child.title,
      url: child.html_url,
      // Only links inside the epic are drawn; blockers elsewhere still count towards status.
      blockedBy: blockers.map(keyOf).filter((k) => inEpic.has(k)),
      status: deriveStatus({
        closed: child.state === "closed",
        running: hasLabel(child, LABELS.running),
        inReview: hasLabel(child, LABELS.review),
        openBlockers: blockers.filter((b) => b.state === "open").length,
      }),
    });
  }
  return { epic: { key: keyOf(epic), title: epic.title, url: epic.html_url }, tickets };
}

/** Rewrites the dependency-tree section of an epic's description. Returns the tree drawn. */
export async function refreshEpicTree(tracker: Tracker, epicNumber: number): Promise<Tree> {
  const tree = await loadEpicTree(tracker, epicNumber);
  const epic = await tracker.getIssue(epicNumber);
  const body = withEpicSection(epic.body ?? "", renderEpicSection(tree));
  if (body !== epic.body) await tracker.setBody(epicNumber, body);
  return tree;
}
