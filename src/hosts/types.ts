/**
 * Where Ash's work lives. A tracker holds tickets; a forge holds the code and
 * its pull requests. GitHub, GitLab and Azure DevOps are both. Linear and Jira
 * are trackers only, and Bitbucket is a forge only, so a team or project in
 * Linear or Jira pairs with a repository on one of the forges. Tickets
 * can also be Markdown files in a folder on this machine, paired in the same way.
 *
 * Every host maps its own records onto the shapes below, which follow
 * GitHub's, so the workflow reads one shape whatever the host.
 */

import type { CiJob } from "./ci.js";
import type { Elsewhere, TicketId } from "./links.js";
import type { TicketStatus } from "./status.js";
import type { TicketHistory } from "./trust.js";

export interface Label {
  name: string;
}

/** A ticket, in the parts Ash reads. `number` is the ticket's number in its tracker. */
export interface Issue {
  number: number;
  title: string;
  body: string | null;
  state: "open" | "closed";
  /** Its web address, or the path of its file where tickets are files. */
  html_url: string;
  labels: Label[];
  /** Why it was closed: `not_planned` and `duplicate` mean nobody did it. */
  state_reason?: string | null;
  assignees?: { login: string }[] | null;
  /** GitHub's id for it in its GraphQL API. */
  node_id?: string;
  /** The name of the tracker it is in, when that isn't the one that was asked. */
  tracker?: string;
  /** GitHub's count of what blocks it, which includes tickets the token can't see. */
  issue_dependencies_summary?: { blocked_by: number; total_blocked_by: number };
  /** Set when the "issue" is really a pull request (GitHub lists both together). */
  pull_request?: unknown;
}

export interface Comment {
  id: number | string;
  body: string | null;
  created_at: string;
  html_url: string;
  user: { login: string } | null;
}

/** The parts of a pull request (a merge request on GitLab) Ash reads. */
export interface PullRequest {
  number: number;
  html_url: string;
  title: string;
  body: string | null;
  draft?: boolean;
  created_at: string;
  head: { ref: string; sha: string };
  base: { ref: string; sha: string };
  /** False when it has merge conflicts. Null while the forge is still working it out. */
  mergeable?: boolean | null;
  /** When it was closed, merged or not. Null or unset while it is open. */
  closed_at?: string | null;
  /** When it was merged. Null or unset if it never was. */
  merged_at?: string | null;
  /** It comes from a fork, where anyone can name a branch like one of Ash's. */
  fork?: boolean;
}

/** A review: its body is the summary a reviewer writes when they submit. */
export interface PullReview {
  id: number | string;
  body: string | null;
  state: string;
  submitted_at?: string | null;
  html_url: string;
  user: { login: string } | null;
}

/** A comment on a line of the diff. */
export interface ReviewComment {
  id: number | string;
  body: string;
  path: string;
  line?: number | null;
  original_line?: number | null;
  created_at: string;
  html_url: string;
  user: { login: string } | null;
}

export interface Conversation {
  comments: Comment[];
  reviews: PullReview[];
  lineComments: ReviewComment[];
}

export interface LabelChange {
  add?: readonly string[];
  remove?: readonly string[];
}

export interface NewIssue {
  title: string;
  body: string;
  /** Any that the tracker doesn't have yet are created. */
  labels: readonly string[];
}

/** Where tickets live: read them, comment on them and label them. */
export interface Tracker {
  readonly kind: "github" | "gitlab" | "linear" | "jira" | "azure" | "files";
  /** How a person names the tracker, such as `steview/ash-sandbox`, `linear:ASH`, `jira:ASH`, `azure:acme/shop` or `files:/home/ann/plans/orders`. */
  readonly name: string;
  /** How a person names a ticket, such as `#12` or `ASH-12`. */
  ticketName(n: number): string;
  /** How branch and run names name a ticket: `12`, or `ash-12` for Linear and Jira. */
  branchKey(n: number): string;
  /** A line for a pull request's description that links it to the ticket and closes it on merge. */
  closingLine(n: number): string;
  getIssue(n: number): Promise<Issue>;
  /** Only those by people who can write to the project, and Ash's own. */
  listComments(n: number): Promise<Comment[]>;
  /** Who released the ticket and who wrote its text, to decide whether Ash can work from it. */
  history(n: number): Promise<TicketHistory>;
  addComment(n: number, body: string): Promise<Comment>;
  /** Removing a label the ticket doesn't have is not an error. */
  setLabels(n: number, change: LabelChange): Promise<void>;
  /** A ticket's own status and where it can go, or undefined where this tracker has none. */
  status(n: number): Promise<TicketStatus | undefined>;
  /**
   * Closes a ticket whose pull request was merged. Only for a tracker where
   * nothing else would: the others have links or rules that do it.
   */
  finish?(n: number): Promise<void>;
  /** Creates any of Ash's labels the tracker doesn't have yet. */
  ensureLabels(): Promise<void>;
  /** Tickets (never pull requests) carrying a label. */
  issuesWithLabel(label: string, state?: "open" | "closed"): Promise<Issue[]>;
  /**
   * The tracker's own links, which can lead to its other projects. `links.ts`
   * adds those written in descriptions, so read them through that.
   */
  parentIssue(n: number): Promise<Issue | undefined>;
  subIssues(n: number): Promise<Issue[]>;
  /** Tickets that must be done before this one. */
  blockedBy(n: number): Promise<Issue[]>;
  /** For `ash doctor`: throws a reason if Ash's sign-in lacks something a run needs here. */
  checkAccess?(): Promise<void>;
  /** How this tracker links tickets, for `ash doctor`. */
  linksNote(): Promise<string>;
  /** Why a ticket can't be told to be this project's, when several projects share the tracker. */
  whyNotOurs?(issue: Issue): string | undefined;
  setBody(n: number, body: string): Promise<void>;
  /** Every open ticket, to find ones that already cover what a plan asks for. */
  openIssues(): Promise<Issue[]>;
  /** Every ticket, open or closed, or only those that changed since a time. */
  allIssues(since?: Date): Promise<Issue[]>;
  /**
   * Assigns a ticket to someone, by their name in the tracker, or with "me" to
   * whoever Ash signs in as. Returns who that is. Throws a reason if it can't.
   */
  assign(n: number, who: string): Promise<string>;
  createIssue(issue: NewIssue): Promise<Issue>;
  /**
   * Links a ticket to one that must be done first. False if the tracker has no
   * such link for these two, so that it has to be written in the description.
   */
  addBlocker(n: number, blocker: TicketId): Promise<boolean>;
  /** Makes a ticket part of an epic in this tracker. False as for `addBlocker`. */
  addToEpic(epic: number, ticket: TicketId): Promise<boolean>;
  /** Whether someone, as `history` names them, can write to this project. */
  trusts?(who: string): Promise<boolean>;
  /** Whether Ash's own sign-in can write here. Unset where nobody else's project can be read. */
  ours?(): Promise<boolean>;
}

export interface NewPull {
  title: string;
  head: string;
  base: string;
  body: string;
  draft: boolean;
}

export interface NewRepo {
  description: string;
  private: boolean;
}

/** Finds out about one repository that may not exist yet, and creates it when a person says so. */
export interface RepoMaker {
  exists(): Promise<boolean>;
  /** Why Ash can't create it and what would change that, or undefined if it seems able to. */
  whyNot(): Promise<string | undefined>;
  /** Creates it with a first commit. Returns its web address. */
  create(repo: NewRepo): Promise<string>;
}

/** Where the code lives: clone it, push to it and open pull requests on it. */
export interface Forge {
  readonly kind: "github" | "gitlab" | "bitbucket" | "azure";
  /** `owner/name`, `group/subgroup/name` on GitLab, `workspace/name` on Bitbucket, or `organisation/project/name` on Azure DevOps. */
  readonly path: string;
  /** The HTTPS URL git clones and pushes. Credentials never go in it. */
  readonly cloneUrl: string;
  /** For `ash doctor`: throws a reason if Ash's sign-in lacks something a run needs here. */
  checkAccess?(): Promise<void>;
  /** Without those from forks, whose branch names anyone can choose. */
  openPulls(): Promise<PullRequest[]>;
  /**
   * The pull requests closed most recently, merged or not, up to 100, without
   * those from forks.
   */
  closedPulls(): Promise<PullRequest[]>;
  /** One pull request, with `mergeable`, which lists may leave out. */
  getPull(n: number): Promise<PullRequest>;
  /** Only what people who can write to the project said, and Ash itself. */
  conversation(n: number): Promise<Conversation>;
  createPull(pull: NewPull): Promise<PullRequest>;
  setPullBody(n: number, body: string): Promise<void>;
  commentOnPull(n: number, body: string): Promise<Comment>;
  /** Does nothing where pull requests have no labels. */
  labelPull(n: number, labels: readonly string[]): Promise<void>;
  /** What the project's own CI says about a pull request's latest commit. Empty if it has none. */
  pullCi(pull: PullRequest): Promise<CiJob[]>;
  /** The same for the latest commit of a branch. */
  branchCi(branch: string): Promise<CiJob[]>;
  /** For `ash doctor`: throws a reason if Ash's sign-in can't read CI results and logs. */
  checkCi(branch: string): Promise<void>;
  /** A file on the default branch, or undefined if it isn't there. */
  readFile(path: string): Promise<string | undefined>;
  /** The address of a file at a commit, which shows an image in a comment to anyone who can see the project. */
  fileUrl(sha: string, path: string): string;
}

/** The tracker and forge for one project. They are the same host unless tickets live somewhere else. */
export interface Hosts {
  tracker: Tracker;
  forge: Forge;
  /** Reaches tickets in other trackers and repositories. Unset, those can't be read. */
  elsewhere?: Elsewhere;
}

/** An address that means something to other people, so not a path on this machine. */
export const webAddress = (url: string | undefined): string | undefined =>
  url && /^https?:\/\//i.test(url) ? url : undefined;

/** Ash's usual branches are `ash/<key>` or `ash/<key>-<slug>`, where the key is the ticket's number or `team-number`. */
export function isTicketBranch(ref: string, key: number | string): boolean {
  return new RegExp(`^ash/${String(key)}(-|$)`, "i").test(ref);
}

/**
 * The hidden first line of Ash's pull requests, which says whose ticket it is
 * whatever the project calls its branches.
 */
export const ticketMarker = (key: number | string): string => `<!-- ash:ticket ${String(key)} -->`;

/**
 * The key of the ticket one of Ash's pull requests is for, or undefined if it
 * isn't Ash's. The marker counts only as the very first thing in the
 * description, and on a branch that names the ticket: other tools' pull
 * requests can quote text that anyone wrote.
 */
export function ticketKeyOf(pull: Pick<PullRequest, "body" | "head">): string | undefined {
  const { ref } = pull.head;
  const marked = /^<!-- ash:ticket ((?:[a-z][a-z0-9_]*-)?(\d+)) -->/i.exec(pull.body ?? "");
  if (marked?.[1] && new RegExp(`(^|\\D)${marked[2] ?? ""}(\\D|$)`).test(ref))
    return marked[1].toLowerCase();
  return /^ash\/((?:[a-z][a-z0-9_]*-)?\d+)(?:-|$)/i.exec(ref)?.[1]?.toLowerCase();
}

/** Whether a pull request is Ash's, for this ticket. */
export const isTicketPull = (
  pull: Pick<PullRequest, "body" | "head">,
  key: number | string,
): boolean => ticketKeyOf(pull) === String(key).toLowerCase();

/** The number of the ticket one of Ash's pull requests is for. */
export function ticketOfPull(pull: Pick<PullRequest, "body" | "head">): number | undefined {
  const digits = /\d+$/.exec(ticketKeyOf(pull) ?? "")?.[0];
  return digits === undefined ? undefined : Number(digits);
}

/** The open pull request Ash opened for a ticket, read in full. */
export async function openPullFor(
  forge: Forge,
  key: number | string,
): Promise<PullRequest | undefined> {
  const pr = (await forge.openPulls()).find((p) => isTicketPull(p, key));
  return pr ? forge.getPull(pr.number) : undefined;
}
