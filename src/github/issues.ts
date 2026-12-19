import { deriveStatus, type Ticket, type Tree } from "../tree/graph.js";
import { renderEpicSection, withEpicSection } from "../tree/render.js";
import { repoPath, type GitHub, type RepoRef } from "./client.js";

export interface Issue {
  id: number;
  number: number;
  title: string;
  body: string | null;
  state: "open" | "closed";
  html_url: string;
  labels: { name: string }[];
  pull_request?: unknown;
}

/** Labels Ash puts on tickets. */
export const LABELS = {
  epic: "ash:epic",
  running: "ash:working",
  review: "ash:review",
  sandbox: "ash:sandbox",
} as const;

const hasLabel = (issue: Issue, name: string): boolean => issue.labels.some((l) => l.name === name);

export function getIssue(gh: GitHub, repo: RepoRef, n: number): Promise<Issue> {
  return gh.get<Issue>(`${repoPath(repo)}/issues/${String(n)}`);
}

export function subIssues(gh: GitHub, repo: RepoRef, n: number): Promise<Issue[]> {
  return gh.list<Issue>(`${repoPath(repo)}/issues/${String(n)}/sub_issues`);
}

export function blockedBy(gh: GitHub, repo: RepoRef, n: number): Promise<Issue[]> {
  return gh.list<Issue>(`${repoPath(repo)}/issues/${String(n)}/dependencies/blocked_by`);
}

/** Reads an epic's sub-issues and their "blocked by" links into a tree. */
export async function loadEpicTree(gh: GitHub, repo: RepoRef, epicNumber: number): Promise<Tree> {
  const epic = await getIssue(gh, repo, epicNumber);
  const children = await subIssues(gh, repo, epicNumber);
  const keyOf = (i: Issue): string => `#${String(i.number)}`;
  const inEpic = new Set(children.map(keyOf));

  const tickets: Ticket[] = [];
  for (const child of children) {
    const blockers = await blockedBy(gh, repo, child.number);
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
export async function refreshEpicTree(
  gh: GitHub,
  repo: RepoRef,
  epicNumber: number,
): Promise<Tree> {
  const tree = await loadEpicTree(gh, repo, epicNumber);
  const epic = await getIssue(gh, repo, epicNumber);
  const body = withEpicSection(epic.body ?? "", renderEpicSection(tree));
  if (body !== epic.body) {
    await gh.request("PATCH", `${repoPath(repo)}/issues/${String(epicNumber)}`, { body });
  }
  return tree;
}
