import type {
  Comment,
  Conversation,
  Forge,
  Issue,
  LabelChange,
  NewIssue,
  NewPull,
  PullRequest,
  PullReview,
  ReviewComment,
  Tracker,
} from "../hosts/types.js";
import type { CiJob } from "../hosts/ci.js";
import { LABELS } from "../hosts/labels.js";
import type { TicketId } from "../hosts/links.js";
import type { Status, TicketStatus } from "../hosts/status.js";
import { onlyWriters, WriteAccess, type Act, type TicketHistory } from "../hosts/trust.js";
import { createOnce } from "../util/retry.js";
import { branchChecks, checkAccessToCi, commitChecks } from "./ci.js";
import { GitHubError, repoPath, type GitHub, type RepoRef } from "./client.js";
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
  type Issue as GitHubIssue,
} from "./issues.js";

/** A pull request as lists give it. The repository is null once a fork is deleted. */
type Listed = PullRequest & { head: { repo?: { full_name: string } | null } };

/** Someone as GitHub's GraphQL API names them: a bot's login has no "[bot]" there. */
type Actor = { __typename: string; login: string } | null;

interface HistoryReply {
  data?: {
    repository: {
      issue: {
        createdAt: string;
        author: Actor;
        lastEditedAt: string | null;
        editor: Actor;
        timelineItems: {
          nodes: { createdAt: string; actor: Actor; label?: { name: string } }[];
        };
      } | null;
    } | null;
  };
  errors?: { message: string }[];
}

/** REST doesn't say who edited a description, so this is GraphQL. */
export const HISTORY_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      createdAt author { __typename login }
      lastEditedAt editor { __typename login }
      timelineItems(last: 100, itemTypes: [LABELED_EVENT, RENAMED_TITLE_EVENT]) {
        nodes {
          ... on LabeledEvent { createdAt actor { __typename login } label { name } }
          ... on RenamedTitleEvent { createdAt actor { __typename login } }
        }
      }
    }
  }
}`;

/** One of GitHub's issue statuses, which are in public preview. */
interface PlanningStatus {
  id: number;
  name: string;
  category: string;
}

const toStatus = (s: PlanningStatus): Status => ({
  id: String(s.id),
  name: s.name,
  stage: ["backlog", "planned"].includes(s.category)
    ? "before"
    : s.category === "started"
      ? "started"
      : "closed",
});

export const LINKS_NOTE = "GitHub's own blocked-by links and sub-issues, across repositories too";

export interface GitHubHostOptions {
  /** Ash's own login when it signs in as an App, whose bot isn't a collaborator. */
  self?: () => Promise<string>;
  log?: (line: string) => void;
}

/** A GitHub repository, as both tracker and forge. */
export class GitHubHost implements Tracker, Forge {
  readonly kind = "github";
  readonly name: string;
  readonly path: string;
  readonly cloneUrl: string;
  private readonly writers: WriteAccess;
  private readonly log: (line: string) => void;
  private readonly self: GitHubHostOptions["self"];

  constructor(
    private readonly gh: GitHub,
    readonly repo: RepoRef,
    opts: GitHubHostOptions = {},
  ) {
    this.name = `${repo.owner}/${repo.name}`;
    this.path = this.name;
    this.cloneUrl = `https://github.com/${this.name}.git`;
    this.log = opts.log ?? (() => undefined);
    this.self = opts.self;
    this.writers = new WriteAccess(async (login) => {
      if (opts.self && (await opts.self()).toLowerCase() === login) return true;
      return this.mayWrite(login);
    });
  }

  private async mayWrite(login: string): Promise<boolean> {
    try {
      // `permission` counts the maintain role as write, and triage as read.
      const { permission } = await this.gh.get<{ permission: string }>(
        `${repoPath(this.repo)}/collaborators/${encodeURIComponent(login)}/permission`,
      );
      return permission === "admin" || permission === "write";
    } catch (err) {
      if (err instanceof GitHubError && err.status === 404) return false;
      throw err;
    }
  }

  private who(user: { login: string } | null): { name: string; canWrite: Promise<boolean> } {
    if (!user) return { name: "a deleted account", canWrite: Promise.resolve(false) };
    return { name: user.login, canWrite: this.writers.has(user.login.toLowerCase()) };
  }

  private onlyWriters<T extends { user: { login: string } | null }>(
    items: readonly T[],
    n: number,
  ): Promise<T[]> {
    return onlyWriters(items, (i) => this.who(i.user), `${this.name}#${String(n)}`, this.log);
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

  async listComments(n: number): Promise<Comment[]> {
    return this.onlyWriters(await listComments(this.gh, this.repo, n), n);
  }

  async history(n: number): Promise<TicketHistory> {
    const reply = await this.gh.request<HistoryReply>("POST", "/graphql", {
      query: HISTORY_QUERY,
      variables: { owner: this.repo.owner, name: this.repo.name, number: n },
    });
    const issue = reply.data?.repository?.issue;
    if (!issue) {
      const why = reply.errors?.map((e) => e.message).join("; ") ?? "no such issue";
      throw new Error(`Could not read the history of ${this.name}#${String(n)}: ${why}`);
    }
    const act = async (at: string, actor: Actor): Promise<Act> => {
      const login = actor?.__typename === "Bot" ? `${actor.login}[bot]` : actor?.login;
      const { name, canWrite } = this.who(login ? { login } : null);
      return { at, by: name, canWrite: await canWrite };
    };
    const events = issue.timelineItems.nodes;
    const renamed = events.filter((e) => !e.label).at(-1);
    return {
      released: await Promise.all(
        events.filter((e) => e.label?.name === LABELS.go).map((e) => act(e.createdAt, e.actor)),
      ),
      written: await Promise.all([
        renamed ? act(renamed.createdAt, renamed.actor) : act(issue.createdAt, issue.author),
        issue.lastEditedAt
          ? act(issue.lastEditedAt, issue.editor)
          : act(issue.createdAt, issue.author),
      ]),
    };
  }

  addComment(n: number, body: string): Promise<Comment> {
    return addComment(this.gh, this.repo, n, body);
  }

  setLabels(n: number, change: LabelChange): Promise<void> {
    return setLabels(this.gh, this.repo, n, change);
  }

  async status(n: number): Promise<TicketStatus | undefined> {
    let choices: PlanningStatus[];
    try {
      choices = await this.gh.get<PlanningStatus[]>(`${repoPath(this.repo)}/planning-statuses`);
    } catch (err) {
      // Issues have no statuses in this repository.
      if (err instanceof GitHubError && err.status === 404) return undefined;
      throw err;
    }
    type Read = { status?: PlanningStatus | null };
    const path = `${repoPath(this.repo)}/issues/${String(n)}`;
    const { status } = await this.gh.get<Read>(path);
    return {
      now: status ? toStatus(status) : undefined,
      choices: choices.map(toStatus),
      move: async (to) => {
        const after = await this.gh.request<Read>("PATCH", path, { status: to.name });
        // GitHub can leave a status out without an error.
        if (after.status?.name !== to.name)
          throw new Error("GitHub didn't change it. Ash's sign-in needs the triage role or above");
      },
    };
  }

  ensureLabels(): Promise<void> {
    return ensureLabels(this.gh, this.repo);
  }

  issuesWithLabel(label: string, state: "open" | "closed" = "open"): Promise<Issue[]> {
    return issuesWithLabel(this.gh, this.repo, label, state);
  }

  /** Says which repository a linked issue is in, when it isn't this one. */
  private place(issue: GitHubIssue): Issue {
    const where = /\/repos\/([^/]+\/[^/]+)$/.exec(issue.repository_url ?? "")?.[1];
    return where && where.toLowerCase() !== this.name.toLowerCase()
      ? { ...issue, tracker: where }
      : issue;
  }

  async parentIssue(n: number): Promise<Issue | undefined> {
    const parent = await parentIssue(this.gh, this.repo, n);
    return parent && this.place(parent);
  }

  async subIssues(n: number): Promise<Issue[]> {
    return (await subIssues(this.gh, this.repo, n)).map((i) => this.place(i));
  }

  async blockedBy(n: number): Promise<Issue[]> {
    return (await blockedBy(this.gh, this.repo, n)).map((i) => this.place(i));
  }

  linksNote(): Promise<string> {
    return Promise.resolve(LINKS_NOTE);
  }

  async setBody(n: number, body: string): Promise<void> {
    await this.gh.request("PATCH", `${repoPath(this.repo)}/issues/${String(n)}`, { body });
  }

  async openIssues(): Promise<Issue[]> {
    const all = await this.gh.list<Issue>(`${repoPath(this.repo)}/issues?state=open`);
    return all.filter((i) => !i.pull_request);
  }

  async allIssues(since?: Date): Promise<Issue[]> {
    const changed = since ? `&since=${since.toISOString()}` : "";
    const all = await this.gh.list<Issue>(`${repoPath(this.repo)}/issues?state=all${changed}`);
    return all.filter((i) => !i.pull_request);
  }

  async assign(n: number, who: string): Promise<string> {
    if (who === "me" && this.self) {
      throw new Error(
        "Ash signs in as a GitHub App, so it can't tell who is running it. Set assign to a person's GitHub name",
      );
    }
    const login = who === "me" ? (await this.gh.get<{ login: string }>("/user")).login : who;
    const path = `${repoPath(this.repo)}/issues/${String(n)}/assignees`;
    const issue = await this.gh.request<Issue>("POST", path, { assignees: [login] });
    // GitHub leaves out people it can't assign, without an error.
    if (issue.assignees?.some((a) => a.login.toLowerCase() === login.toLowerCase())) return login;
    throw new Error(
      `GitHub didn't assign ${login}. Check the name, and that they have access to ${this.name}`,
    );
  }

  /** GitHub creates labels it doesn't know, without a colour, so Ash's own are made first. */
  async createIssue(issue: NewIssue): Promise<Issue> {
    return this.gh.request<Issue>("POST", `${repoPath(this.repo)}/issues`, issue);
  }

  /** The id that links use, for an issue in any repository on GitHub. */
  private async linkId(t: TicketId): Promise<number | undefined> {
    if (!/^[\w.-]+\/[\w.-]+$/.test(t.tracker)) return undefined;
    const path = `/repos/${t.tracker}/issues/${String(t.number)}`;
    return (await this.gh.get<GitHubIssue>(path)).id;
  }

  private async link(path: string, field: string, t: TicketId): Promise<boolean> {
    const id = await this.linkId(t);
    if (id === undefined) return false;
    try {
      await this.gh.request("POST", `${repoPath(this.repo)}/issues/${path}`, { [field]: id });
      return true;
    } catch (err) {
      // Such as an epic that is full, or a repository whose issues GitHub won't link from here.
      const refused = err instanceof GitHubError && [403, 404, 410, 422].includes(err.status);
      if (refused && !/rate limit/i.test(err.message)) return false;
      throw err;
    }
  }

  addBlocker(n: number, blocker: TicketId): Promise<boolean> {
    return this.link(`${String(n)}/dependencies/blocked_by`, "issue_id", blocker);
  }

  addToEpic(epic: number, ticket: TicketId): Promise<boolean> {
    return this.link(`${String(epic)}/sub_issues`, "sub_issue_id", ticket);
  }

  async ours(): Promise<boolean> {
    const repo = await this.gh.get<{ permissions?: { push?: boolean } }>(repoPath(this.repo));
    return repo.permissions?.push === true;
  }

  trusts(who: string): Promise<boolean> {
    return this.writers.has(who.toLowerCase());
  }

  async openPulls(): Promise<PullRequest[]> {
    const pulls = await this.gh.list<Listed>(`${repoPath(this.repo)}/pulls?state=open`);
    return pulls.filter((p) => !this.fromFork(p));
  }

  /** Anyone can open a pull request from a fork, with a branch named like one of Ash's. */
  private fromFork(p: Listed): boolean {
    const from = p.head.repo;
    return from !== undefined && from?.full_name.toLowerCase() !== this.name.toLowerCase();
  }

  async closedPulls(): Promise<PullRequest[]> {
    const pulls = await this.gh.get<Listed[]>(
      `${repoPath(this.repo)}/pulls?state=closed&sort=updated&direction=desc&per_page=100`,
    );
    return pulls.filter((p) => !this.fromFork(p));
  }

  async getPull(n: number): Promise<PullRequest> {
    const pull = await this.gh.get<Listed>(`${repoPath(this.repo)}/pulls/${String(n)}`);
    return { ...pull, fork: this.fromFork(pull) };
  }

  async conversation(n: number): Promise<Conversation> {
    const path = `${repoPath(this.repo)}/pulls/${String(n)}`;
    const [comments, reviews, lineComments] = await Promise.all([
      this.gh.list<Comment>(`${repoPath(this.repo)}/issues/${String(n)}/comments`),
      this.gh.list<PullReview>(`${path}/reviews`),
      this.gh.list<ReviewComment>(`${path}/comments`),
    ]);
    const all = await this.onlyWriters([...comments, ...reviews, ...lineComments], n);
    const heard = new Set<unknown>(all);
    return {
      comments: comments.filter((c) => heard.has(c)),
      reviews: reviews.filter((r) => heard.has(r)),
      lineComments: lineComments.filter((c) => heard.has(c)),
    };
  }

  createPull(pull: NewPull): Promise<PullRequest> {
    return createOnce(
      () => this.gh.request<PullRequest>("POST", `${repoPath(this.repo)}/pulls`, pull),
      async () => (await this.openPulls()).find((p) => p.head.ref === pull.head),
    );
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

  pullCi(pull: PullRequest): Promise<CiJob[]> {
    return commitChecks(this.gh, this.repo, pull.head.sha);
  }

  branchCi(branch: string): Promise<CiJob[]> {
    return branchChecks(this.gh, this.repo, branch);
  }

  checkCi(branch: string): Promise<void> {
    return checkAccessToCi(this.gh, this.repo, branch);
  }

  async readFile(path: string): Promise<string | undefined> {
    try {
      const file = await this.gh.get<{ content?: string }>(
        `${repoPath(this.repo)}/contents/${path}`,
      );
      return Buffer.from(file.content ?? "", "base64").toString("utf8");
    } catch (err) {
      if (err instanceof GitHubError && err.status === 404) return undefined;
      throw err;
    }
  }

  fileUrl(sha: string, path: string): string {
    return `https://github.com/${this.path}/blob/${sha}/${path}?raw=true`;
  }
}
