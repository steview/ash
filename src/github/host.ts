import type {
  Comment,
  Conversation,
  Forge,
  Issue,
  LabelChange,
  NewPull,
  PullRequest,
  PullReview,
  ReviewComment,
  Tracker,
} from "../hosts/types.js";
import { repoPath, type GitHub, type RepoRef } from "./client.js";
import {
  addComment,
  blockedBy,
  ensureLabels,
  getIssue,
  issuesWithLabel,
  listComments,
  parentIssue,
  setLabels,
  subIssues,
} from "./issues.js";

/** A GitHub repository, as both tracker and forge. */
export class GitHubHost implements Tracker, Forge {
  readonly kind = "github";
  readonly name: string;
  readonly path: string;
  readonly cloneUrl: string;

  constructor(
    private readonly gh: GitHub,
    readonly repo: RepoRef,
  ) {
    this.name = `${repo.owner}/${repo.name}`;
    this.path = this.name;
    this.cloneUrl = `https://github.com/${this.name}.git`;
  }

  ticketName(n: number): string {
    return `#${String(n)}`;
  }

  branchKey(n: number): string {
    return String(n);
  }

  closingLine(n: number): string {
    return `Closes #${String(n)}`;
  }

  getIssue(n: number): Promise<Issue> {
    return getIssue(this.gh, this.repo, n);
  }

  listComments(n: number): Promise<Comment[]> {
    return listComments(this.gh, this.repo, n);
  }

  addComment(n: number, body: string): Promise<Comment> {
    return addComment(this.gh, this.repo, n, body);
  }

  setLabels(n: number, change: LabelChange): Promise<void> {
    return setLabels(this.gh, this.repo, n, change);
  }

  ensureLabels(): Promise<void> {
    return ensureLabels(this.gh, this.repo);
  }

  issuesWithLabel(label: string, state: "open" | "closed" = "open"): Promise<Issue[]> {
    return issuesWithLabel(this.gh, this.repo, label, state);
  }

  parentIssue(n: number): Promise<Issue | undefined> {
    return parentIssue(this.gh, this.repo, n);
  }

  subIssues(n: number): Promise<Issue[]> {
    return subIssues(this.gh, this.repo, n);
  }

  blockedBy(n: number): Promise<Issue[]> {
    return blockedBy(this.gh, this.repo, n);
  }

  async setBody(n: number, body: string): Promise<void> {
    await this.gh.request("PATCH", `${repoPath(this.repo)}/issues/${String(n)}`, { body });
  }

  openPulls(): Promise<PullRequest[]> {
    return this.gh.list<PullRequest>(`${repoPath(this.repo)}/pulls?state=open`);
  }

  getPull(n: number): Promise<PullRequest> {
    return this.gh.get<PullRequest>(`${repoPath(this.repo)}/pulls/${String(n)}`);
  }

  async conversation(n: number): Promise<Conversation> {
    const path = `${repoPath(this.repo)}/pulls/${String(n)}`;
    const [comments, reviews, lineComments] = await Promise.all([
      this.gh.list<Comment>(`${repoPath(this.repo)}/issues/${String(n)}/comments`),
      this.gh.list<PullReview>(`${path}/reviews`),
      this.gh.list<ReviewComment>(`${path}/comments`),
    ]);
    return { comments, reviews, lineComments };
  }

  createPull(pull: NewPull): Promise<PullRequest> {
    return this.gh.request<PullRequest>("POST", `${repoPath(this.repo)}/pulls`, pull);
  }

  async setPullBody(n: number, body: string): Promise<void> {
    await this.gh.request("PATCH", `${repoPath(this.repo)}/pulls/${String(n)}`, { body });
  }

  commentOnPull(n: number, body: string): Promise<Comment> {
    return addComment(this.gh, this.repo, n, body);
  }

  labelPull(n: number, labels: readonly string[]): Promise<void> {
    return setLabels(this.gh, this.repo, n, { add: labels });
  }
}
