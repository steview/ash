import { GitHubError, repoPath, type GitHub, type RepoRef } from "./client.js";
import { createOnce, sameComment } from "../util/retry.js";

import type { Comment, Issue as HostIssue } from "../hosts/types.js";
export type { Comment } from "../hosts/types.js";

/** An issue as GitHub returns it: its `id` links sub-issues and dependencies. */
export interface Issue extends HostIssue {
  id: number;
  /** The API's address for the repository it is in. */
  repository_url?: string;
}

export { LABELS, LABEL_DEFINITIONS } from "../hosts/labels.js";
import { LABEL_DEFINITIONS } from "../hosts/labels.js";

export function listComments(gh: GitHub, repo: RepoRef, n: number): Promise<Comment[]> {
  return gh.list<Comment>(`${repoPath(repo)}/issues/${String(n)}/comments`);
}

export function addComment(gh: GitHub, repo: RepoRef, n: number, body: string): Promise<Comment> {
  const from = Date.now();
  return createOnce(
    () => gh.request<Comment>("POST", `${repoPath(repo)}/issues/${String(n)}/comments`, { body }),
    async () => sameComment(await listComments(gh, repo, n), body, from),
  );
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

export function getIssue(gh: GitHub, repo: RepoRef, n: number): Promise<Issue> {
  return gh.get<Issue>(`${repoPath(repo)}/issues/${String(n)}`);
}

export function subIssues(gh: GitHub, repo: RepoRef, n: number): Promise<Issue[]> {
  return gh.list<Issue>(`${repoPath(repo)}/issues/${String(n)}/sub_issues`);
}

export function blockedBy(gh: GitHub, repo: RepoRef, n: number): Promise<Issue[]> {
  return gh.list<Issue>(`${repoPath(repo)}/issues/${String(n)}/dependencies/blocked_by`);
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
