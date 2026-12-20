import { deriveStatus, type Ticket, type Tree } from "../tree/graph.js";
import { renderEpicSection, withEpicSection } from "../tree/render.js";
import { GitHubError, repoPath, type GitHub, type RepoRef } from "./client.js";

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

/** Labels Ash puts on tickets, and the two a person uses. */
export const LABELS = {
  epic: "ash:epic",
  go: "ash:go",
  noPlan: "ash:no-plan",
  planning: "ash:planning",
  planReview: "ash:plan-review",
  running: "ash:working",
  needsHuman: "ash:needs-human",
  review: "ash:pr-open",
  /** On a pull request: Ash couldn't run the check meaningfully, so nothing is verified. */
  unverified: "ash:unverified",
  sandbox: "ash:sandbox",
} as const;

export const LABEL_DEFINITIONS: readonly { name: string; color: string; description: string }[] = [
  {
    name: LABELS.go,
    color: "0e8a16",
    description: "Start, approve the plan, carry on after an answer, or act on PR comments",
  },
  { name: LABELS.noPlan, color: "c2e0c6", description: "Small, fully specified: skip plan review" },
  {
    name: LABELS.planning,
    color: "fbca04",
    description: "Ash is investigating and drafting a plan",
  },
  {
    name: LABELS.planReview,
    color: "d93f0b",
    description: "Ash posted a plan and is waiting for a person",
  },
  { name: LABELS.running, color: "1d76db", description: "Ash is working on this" },
  { name: LABELS.needsHuman, color: "b60205", description: "Ash stopped and needs a person" },
  { name: LABELS.review, color: "8a63d2", description: "Ash has opened a pull request for this" },
  {
    name: LABELS.unverified,
    color: "fbca04",
    description: "Ash couldn't run the check, so this pull request is unverified",
  },
  {
    name: LABELS.epic,
    color: "5319e7",
    description: "An epic: work is done through its sub-issues",
  },
  { name: LABELS.sandbox, color: "bfbfbf", description: "Created by an Ash sandbox reset" },
];

export interface Comment {
  id: number;
  body: string | null;
  created_at: string;
  html_url: string;
  user: { login: string } | null;
}

export function listComments(gh: GitHub, repo: RepoRef, n: number): Promise<Comment[]> {
  return gh.list<Comment>(`${repoPath(repo)}/issues/${String(n)}/comments`);
}

export function addComment(gh: GitHub, repo: RepoRef, n: number, body: string): Promise<Comment> {
  return gh.request<Comment>("POST", `${repoPath(repo)}/issues/${String(n)}/comments`, { body });
}

/** Adds and removes labels on an issue. Removing a label it doesn't have is not an error. */
export async function setLabels(
  gh: GitHub,
  repo: RepoRef,
  n: number,
  change: { add?: readonly string[]; remove?: readonly string[] },
): Promise<void> {
  const base = `${repoPath(repo)}/issues/${String(n)}/labels`;
  for (const name of change.remove ?? []) {
    try {
      await gh.request("DELETE", `${base}/${encodeURIComponent(name)}`);
    } catch (err) {
      if (!(err instanceof GitHubError && err.status === 404)) throw err;
    }
  }
  if (change.add?.length) await gh.request("POST", base, { labels: change.add });
}

/** Creates any of Ash's labels the repository doesn't have yet. */
export async function ensureLabels(gh: GitHub, repo: RepoRef): Promise<void> {
  const existing = new Set(
    (await gh.list<{ name: string }>(`${repoPath(repo)}/labels`)).map((l) => l.name),
  );
  for (const label of LABEL_DEFINITIONS) {
    if (!existing.has(label.name)) await gh.request("POST", `${repoPath(repo)}/labels`, label);
  }
}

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

/** Open or closed issues (not pull requests) carrying a label. */
export async function issuesWithLabel(
  gh: GitHub,
  repo: RepoRef,
  label: string,
  state: "open" | "closed" = "open",
): Promise<Issue[]> {
  const all = await gh.list<Issue>(
    `${repoPath(repo)}/issues?state=${state}&labels=${encodeURIComponent(label)}`,
  );
  return all.filter((i) => !i.pull_request);
}

/** The epic an issue belongs to, if it is a sub-issue. */
export async function parentIssue(
  gh: GitHub,
  repo: RepoRef,
  n: number,
): Promise<Issue | undefined> {
  try {
    return await gh.get<Issue>(`${repoPath(repo)}/issues/${String(n)}/parent`);
  } catch (err) {
    if (err instanceof GitHubError && err.status === 404) return undefined;
    throw err;
  }
}

/** Whether a branch has an open pull request. */
export async function hasOpenPullRequest(
  gh: GitHub,
  repo: RepoRef,
  branch: string,
): Promise<boolean> {
  const prs = await gh.get<unknown[]>(
    `${repoPath(repo)}/pulls?state=open&head=${encodeURIComponent(`${repo.owner}:${branch}`)}`,
  );
  return prs.length > 0;
}
