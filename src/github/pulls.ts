import { repoPath, type GitHub, type RepoRef } from "./client.js";
import type { Comment } from "./issues.js";

/** The parts of a pull request Ash reads. */
export interface PullRequest {
  number: number;
  html_url: string;
  title: string;
  body: string | null;
  draft?: boolean;
  created_at: string;
  head: { ref: string; sha: string };
  base: { ref: string; sha: string };
  /** False when it has merge conflicts. Null while GitHub is still working it out. */
  mergeable?: boolean | null;
}

/** A review: its body is the summary a reviewer writes when they submit. */
export interface PullReview {
  id: number;
  body: string | null;
  state: string;
  submitted_at?: string | null;
  html_url: string;
  user: { login: string } | null;
}

/** A comment on a line of the diff. */
export interface ReviewComment {
  id: number;
  body: string;
  path: string;
  line?: number | null;
  original_line?: number | null;
  created_at: string;
  html_url: string;
  user: { login: string } | null;
  in_reply_to_id?: number;
}

/** Ash's branches are `ash/<number>` or `ash/<number>-<slug>`. */
export function isTicketBranch(ref: string, ticket: number): boolean {
  return new RegExp(`^ash/${String(ticket)}(-|$)`).test(ref);
}

/**
 * The open pull request Ash opened for a ticket, found by its branch, or
 * undefined. Read with `getPull` for `mergeable`, which lists leave out.
 */
export async function openPullFor(
  gh: GitHub,
  repo: RepoRef,
  ticket: number,
): Promise<PullRequest | undefined> {
  const open = await gh.list<PullRequest>(`${repoPath(repo)}/pulls?state=open`);
  const pr = open.find((p) => isTicketBranch(p.head.ref, ticket));
  return pr ? getPull(gh, repo, pr.number) : undefined;
}

export function getPull(gh: GitHub, repo: RepoRef, n: number): Promise<PullRequest> {
  return gh.get<PullRequest>(`${repoPath(repo)}/pulls/${String(n)}`);
}

/** Everything people said on a pull request: comments, reviews and comments on lines. */
export async function pullConversation(
  gh: GitHub,
  repo: RepoRef,
  n: number,
): Promise<{ comments: Comment[]; reviews: PullReview[]; lineComments: ReviewComment[] }> {
  const path = `${repoPath(repo)}/pulls/${String(n)}`;
  const [comments, reviews, lineComments] = await Promise.all([
    gh.list<Comment>(`${repoPath(repo)}/issues/${String(n)}/comments`),
    gh.list<PullReview>(`${path}/reviews`),
    gh.list<ReviewComment>(`${path}/comments`),
  ]);
  return { comments, reviews, lineComments };
}
