import type { CiJob } from "../hosts/ci.js";
import { LABEL_DEFINITIONS, LABELS } from "../hosts/labels.js";
import type { TicketId } from "../hosts/links.js";
import type { Status, TicketStatus } from "../hosts/status.js";
import { once, onlyWriters, WriteAccess, type Act, type TicketHistory } from "../hosts/trust.js";
import type {
  Comment,
  Conversation,
  Forge,
  Issue,
  LabelChange,
  NewIssue,
  NewPull,
  PullRequest,
  ReviewComment,
  Tracker,
} from "../hosts/types.js";
import { createOnce, HostError, sameComment } from "../util/retry.js";
import { branchJobs, pullJobs } from "./ci.js";

export class GitLabError extends HostError {
  override name = "GitLabError";
  constructor(
    status: number,
    readonly method: string,
    readonly path: string,
    detail: string,
  ) {
    super(status, `GitLab ${method} ${path} failed with ${String(status)}: ${detail}`);
  }
}

/** GitLab answered a GraphQL query with an error. */
class GitLabQueryError extends Error {
  override name = "GitLabQueryError";
}

type Fetch = typeof fetch;

/** A small GitLab REST client, signed in with a personal, project or group access token. */
export class GitLab {
  readonly apiUrl: string;

  constructor(
    private readonly token: string,
    /** The instance, such as https://gitlab.com or a self-managed one. */
    readonly baseUrl = "https://gitlab.com",
    private readonly fetchFn: Fetch = fetch,
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.apiUrl = `${this.baseUrl}/api/v4`;
  }

  request<T>(method: string, path: string, body?: unknown): Promise<T> {
    return this.send(method, `${this.apiUrl}${path}`, path, body);
  }

  /** Reads something that isn't JSON, such as a job's log. */
  text(path: string): Promise<string> {
    return this.read("GET", `${this.apiUrl}${path}`, path);
  }

  private async send<T>(method: string, url: string, path: string, body?: unknown): Promise<T> {
    const text = await this.read(method, url, path, body);
    return (text ? JSON.parse(text) : undefined) as T;
  }

  private async read(method: string, url: string, path: string, body?: unknown): Promise<string> {
    const res = await this.fetchFn(url, {
      method,
      headers: {
        "private-token": this.token,
        "user-agent": "ash",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    if (!res.ok) throw new GitLabError(res.status, method, path, text.slice(0, 500));
    return text;
  }

  /** For what GitLab's REST API leaves out. */
  async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const reply = await this.send<{ data?: T | null; errors?: { message: string }[] }>(
      "POST",
      `${this.baseUrl}/api/graphql`,
      "/graphql",
      { query, variables },
    );
    if (reply.data && !reply.errors?.length) return reply.data;
    const says = reply.errors?.map((e) => e.message).join("; ") ?? "no answer";
    throw new GitLabQueryError(`GitLab couldn't do that: ${says.slice(0, 500)}`);
  }

  get<T>(path: string): Promise<T> {
    return this.request<T>("GET", path);
  }

  /** Reads every page of a list endpoint, 100 at a time. */
  async list<T>(path: string): Promise<T[]> {
    const all: T[] = [];
    const sep = path.includes("?") ? "&" : "?";
    for (let page = 1; ; page += 1) {
      const batch = await this.get<T[]>(`${path}${sep}per_page=100&page=${String(page)}`);
      all.push(...batch);
      if (batch.length < 100) return all;
    }
  }
}

interface GlUser {
  id: number;
  username: string;
}

/** GitLab's Developer role, the first that can push. */
const DEVELOPER = 30;

/** GitLab's own notes on an issue whose title or description someone changed. */
const RETITLED = /^(<p>)?changed (the )?title\b/;
const REWRITTEN = /^(<p>)?changed (the )?description\b/;

interface GlIssue {
  created_at: string;
  author: GlUser | null;
  iid: number;
  project_id: number;
  title: string;
  description: string | null;
  state: string;
  web_url: string;
  labels: string[];
  assignees?: GlUser[] | null;
  link_type?: string;
  /** `full` is `group/name#12`. */
  references?: { full?: string };
}

interface GlNote {
  id: number;
  body: string;
  created_at: string;
  system: boolean;
  type?: string | null;
  author: GlUser | null;
  position?: {
    new_path?: string | null;
    old_path?: string | null;
    new_line?: number | null;
    old_line?: number | null;
  } | null;
}

interface GlMergeRequest {
  iid: number;
  web_url: string;
  title: string;
  description: string | null;
  draft?: boolean;
  work_in_progress?: boolean;
  created_at: string;
  source_branch: string;
  target_branch: string;
  sha: string;
  source_project_id?: number;
  target_project_id?: number;
  state?: string;
  closed_at?: string | null;
  merged_at?: string | null;
  diff_refs?: { base_sha?: string | null } | null;
  has_conflicts?: boolean;
  detailed_merge_status?: string;
}

interface GlStatus {
  id: string;
  name: string;
  category: string;
}

interface GlWorkItem {
  id: string;
  /** Each widget of the other kinds is an empty object. */
  widgets: { status?: GlStatus | null }[];
  workItemType: { widgetDefinitions: { allowedStatuses?: GlStatus[] | null }[] | null };
}

const toStatus = (s: GlStatus): Status => ({
  id: s.id,
  name: s.name,
  stage:
    s.category === "in_progress"
      ? "started"
      : ["triage", "to_do"].includes(s.category)
        ? "before"
        : "closed",
});

export const STATUS_QUERY = `query($path: ID!, $iid: String!) {
  project(fullPath: $path) {
    workItems(iid: $iid) {
      nodes {
        id
        widgets { ... on WorkItemWidgetStatus { status { id name category } } }
        workItemType {
          widgetDefinitions {
            ... on WorkItemWidgetDefinitionStatus { allowedStatuses { id name category } }
          }
        }
      }
    }
  }
}`;

export const STATUS_MUTATION = `mutation($id: WorkItemID!, $status: WorkItemsStatusesStatusID!) {
  workItemUpdate(input: { id: $id, statusWidget: { status: $status } }) { errors }
}`;

const toIssue = (i: GlIssue): Issue => ({
  number: i.iid,
  title: i.title,
  body: i.description,
  state: i.state === "closed" ? "closed" : "open",
  html_url: i.web_url,
  labels: i.labels.map((name) => ({ name })),
  assignees: (i.assignees ?? []).map((a) => ({ login: a.username })),
});

const toComment = (n: GlNote, pageUrl: string): Comment => ({
  id: n.id,
  body: n.body,
  created_at: n.created_at,
  html_url: `${pageUrl}#note_${String(n.id)}`,
  user: n.author ? { login: n.author.username } : null,
});

/** GitLab works out conflicts in the background: these states mean it hasn't yet. */
const STILL_CHECKING = new Set(["unchecked", "checking", "preparing", "approvals_syncing"]);

export function toPull(m: GlMergeRequest): PullRequest {
  return {
    number: m.iid,
    html_url: m.web_url,
    title: m.title,
    body: m.description,
    draft: m.draft ?? m.work_in_progress ?? false,
    created_at: m.created_at,
    head: { ref: m.source_branch, sha: m.sha },
    base: { ref: m.target_branch, sha: m.diff_refs?.base_sha ?? "" },
    mergeable: m.has_conflicts
      ? false
      : STILL_CHECKING.has(m.detailed_merge_status ?? "")
        ? null
        : true,
    closed_at: m.closed_at ?? m.merged_at ?? null,
    merged_at: m.merged_at ?? null,
    fork: m.source_project_id !== m.target_project_id,
  };
}

/** Splits a merge request's notes into general comments and comments on lines. */
export function toConversation(notes: readonly GlNote[], pageUrl: string): Conversation {
  const comments: Comment[] = [];
  const lineComments: ReviewComment[] = [];
  for (const n of notes) {
    if (n.system) continue;
    const path = n.position?.new_path ?? n.position?.old_path;
    if (n.type === "DiffNote" && path) {
      lineComments.push({
        id: n.id,
        body: n.body,
        path,
        line: n.position?.new_line ?? null,
        original_line: n.position?.old_line ?? null,
        created_at: n.created_at,
        html_url: `${pageUrl}#note_${String(n.id)}`,
        user: n.author ? { login: n.author.username } : null,
      });
    } else {
      comments.push(toComment(n, pageUrl));
    }
  }
  const byTime = (a: { created_at: string }, b: { created_at: string }): number =>
    a.created_at.localeCompare(b.created_at);
  return { comments: comments.sort(byTime), reviews: [], lineComments: lineComments.sort(byTime) };
}

/**
 * A GitLab project, as both tracker and forge. Merge requests stand in for
 * pull requests. GitLab's free tier has no blocking links, and Ash doesn't read
 * its epics or child items, so those links come from descriptions instead.
 */
export class GitLabHost implements Tracker, Forge {
  readonly kind = "gitlab";
  readonly name: string;
  readonly cloneUrl: string;
  private readonly project: string;
  private readonly writers: WriteAccess;
  private readonly self: () => Promise<GlUser>;

  constructor(
    private readonly gl: GitLab,
    /** `group/name`, or `group/subgroup/name`. */
    readonly path: string,
    private readonly log: (line: string) => void = () => undefined,
  ) {
    this.name = `gitlab:${path}`;
    this.cloneUrl = `${gl.baseUrl}/${path}.git`;
    this.project = `/projects/${encodeURIComponent(path)}`;
    this.self = once(() => gl.get<GlUser>("/user"));
    this.writers = new WriteAccess((id) => this.mayWrite(Number(id)));
  }

  /** Whether a user can push: Ash itself, or a member with the Developer role or above. */
  private async mayWrite(id: number): Promise<boolean> {
    try {
      const member = await this.gl.get<{ access_level: number; state?: string }>(
        `${this.project}/members/all/${String(id)}`,
      );
      if (member.access_level >= DEVELOPER && (member.state ?? "active") === "active") return true;
    } catch (err) {
      if (!(err instanceof GitLabError && err.status === 404)) throw err;
    }
    // An administrator's token works without being a member.
    return (await this.self()).id === id;
  }

  private who(user: GlUser | null): { name: string; canWrite: Promise<boolean> } {
    if (!user) return { name: "a deleted account", canWrite: Promise.resolve(false) };
    return { name: user.username, canWrite: this.writers.has(String(user.id)) };
  }

  /** People's notes, without GitLab's own, by those who can write. */
  private heard(notes: readonly GlNote[], where: string): Promise<GlNote[]> {
    return onlyWriters(
      notes.filter((x) => !x.system),
      (x) => this.who(x.author),
      `${this.name}${where}`,
      this.log,
    );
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

  private issuePath(n: number): string {
    return `${this.project}/issues/${String(n)}`;
  }

  async getIssue(n: number): Promise<Issue> {
    return toIssue(await this.gl.get<GlIssue>(this.issuePath(n)));
  }

  async listComments(n: number): Promise<Comment[]> {
    const [issue, notes] = await Promise.all([
      this.gl.get<GlIssue>(this.issuePath(n)),
      this.gl.list<GlNote>(`${this.issuePath(n)}/notes?sort=asc&order_by=created_at`),
    ]);
    return (await this.heard(notes, `#${String(n)}`)).map((x) => toComment(x, issue.web_url));
  }

  async history(n: number): Promise<TicketHistory> {
    const [issue, notes, labels] = await Promise.all([
      this.gl.get<GlIssue>(this.issuePath(n)),
      this.gl.list<GlNote>(`${this.issuePath(n)}/notes?sort=asc&order_by=created_at`),
      this.gl.list<{
        user: GlUser | null;
        created_at: string;
        label: { name: string } | null;
        action: string;
      }>(`${this.issuePath(n)}/resource_label_events`),
    ]);
    const act = async (at: string, user: GlUser | null): Promise<Act> => {
      const { name, canWrite } = this.who(user);
      return { at, by: name, canWrite: await canWrite };
    };
    const lastChange = (what: RegExp): Promise<Act> => {
      const note = notes.filter((x) => x.system && what.test(x.body)).at(-1);
      return note ? act(note.created_at, note.author) : act(issue.created_at, issue.author);
    };
    return {
      released: await Promise.all(
        labels
          .filter((e) => e.action === "add" && e.label?.name === LABELS.go)
          .map((e) => act(e.created_at, e.user)),
      ),
      written: await Promise.all([lastChange(RETITLED), lastChange(REWRITTEN)]),
    };
  }

  async addComment(n: number, body: string): Promise<Comment> {
    const issue = await this.gl.get<GlIssue>(this.issuePath(n));
    return toComment(await this.addNote(this.issuePath(n), body), issue.web_url);
  }

  private addNote(on: string, body: string): Promise<GlNote> {
    const from = Date.now();
    const notes = `${on}/notes`;
    return createOnce(
      () => this.gl.request<GlNote>("POST", notes, { body }),
      async () => sameComment(await this.gl.list<GlNote>(`${notes}?sort=asc`), body, from),
    );
  }

  async setLabels(n: number, change: LabelChange): Promise<void> {
    const edit = labelEdit(change);
    if (Object.keys(edit).length) await this.gl.request("PUT", this.issuePath(n), edit);
  }

  /** Statuses need GitLab Premium or above, and 18.2 or later. */
  async status(n: number): Promise<TicketStatus | undefined> {
    let item: GlWorkItem | undefined;
    try {
      const { project } = await this.gl.graphql<{
        project: { workItems: { nodes: GlWorkItem[] } } | null;
      }>(STATUS_QUERY, { path: this.path, iid: String(n) });
      item = project?.workItems.nodes[0];
    } catch (err) {
      // An older GitLab, which doesn't know the words.
      if (err instanceof GitLabQueryError && /doesn't exist|No such type/i.test(err.message))
        return undefined;
      throw err;
    }
    if (!item) throw new Error(`GitLab shows no work item for #${String(n)}`);
    const { id, widgets, workItemType } = item;
    const choices = (workItemType.widgetDefinitions ?? []).flatMap((w) => w.allowedStatuses ?? []);
    if (!choices.length) return undefined;
    const now = widgets.find((w) => w.status)?.status;
    return {
      now: now ? toStatus(now) : undefined,
      choices: choices.map(toStatus),
      move: async (to) => {
        const { workItemUpdate } = await this.gl.graphql<{
          workItemUpdate: { errors: string[] } | null;
        }>(STATUS_MUTATION, { id, status: to.id });
        const errors = workItemUpdate?.errors ?? ["no answer"];
        if (errors.length) throw new Error(`GitLab said: ${errors.join("; ")}`);
      },
    };
  }

  async ensureLabels(): Promise<void> {
    const existing = new Set(
      (await this.gl.list<{ name: string }>(`${this.project}/labels`)).map((l) => l.name),
    );
    for (const label of LABEL_DEFINITIONS) {
      if (existing.has(label.name)) continue;
      await this.gl.request("POST", `${this.project}/labels`, {
        name: label.name,
        color: `#${label.color}`,
        description: label.description,
      });
    }
  }

  async issuesWithLabel(label: string, state: "open" | "closed" = "open"): Promise<Issue[]> {
    const glState = state === "open" ? "opened" : "closed";
    const issues = await this.gl.list<GlIssue>(
      `${this.project}/issues?state=${glState}&labels=${encodeURIComponent(label)}`,
    );
    return issues.map(toIssue);
  }

  parentIssue(): Promise<Issue | undefined> {
    return Promise.resolve(undefined);
  }

  subIssues(): Promise<Issue[]> {
    return Promise.resolve([]);
  }

  /** Issues linked as blocking this one, in any project. Needs GitLab Premium or above. */
  async blockedBy(n: number): Promise<Issue[]> {
    const links = await this.gl.get<GlIssue[]>(`${this.issuePath(n)}/links`);
    return links
      .filter((l) => l.link_type === "is_blocked_by")
      .map((l) => {
        const where = l.references?.full?.replace(/#\d+$/, "");
        return where && where.toLowerCase() !== this.path.toLowerCase()
          ? { ...toIssue(l), tracker: `gitlab:${where}` }
          : toIssue(l);
      });
  }

  async linksNote(): Promise<string> {
    const { namespace } = await this.gl.get<{ namespace: { id: number } }>(this.project);
    // Only owners see a group's plan, and self-managed instances have none.
    const plan = await this.gl.get<{ plan?: string }>(`/namespaces/${String(namespace.id)}`).then(
      (ns) => ns.plan,
      () => undefined,
    );
    const written = "a `Blocked by` list in the ticket's description";
    if (plan === undefined)
      return `GitLab's blocking links on Premium and Ultimate, and ${written}`;
    return /^(free|default)$/i.test(plan)
      ? `${written}, because GitLab's free tier has no blocking links`
      : `GitLab's own blocking links, across projects too`;
  }

  async setBody(n: number, body: string): Promise<void> {
    await this.gl.request("PUT", this.issuePath(n), { description: body });
  }

  async openIssues(): Promise<Issue[]> {
    return (await this.gl.list<GlIssue>(`${this.project}/issues?state=opened`)).map(toIssue);
  }

  async allIssues(since?: Date): Promise<Issue[]> {
    const changed = since ? `&updated_after=${since.toISOString()}` : "";
    return (await this.gl.list<GlIssue>(`${this.project}/issues?state=all${changed}`)).map(toIssue);
  }

  async assign(n: number, who: string): Promise<string> {
    const user =
      who === "me"
        ? await this.self()
        : (await this.gl.get<GlUser[]>(`/users?username=${encodeURIComponent(who)}`))[0];
    if (!user) throw new Error(`GitLab has nobody called ${who}`);
    const issue = await this.gl.request<GlIssue>("PUT", this.issuePath(n), {
      assignee_ids: [user.id],
    });
    if (issue.assignees?.some((a) => a.id === user.id)) return user.username;
    throw new Error(
      `GitLab didn't assign ${user.username}. Check that they are a member of ${this.path}`,
    );
  }

  async createIssue(issue: NewIssue): Promise<Issue> {
    return toIssue(
      await this.gl.request<GlIssue>("POST", `${this.project}/issues`, {
        title: issue.title,
        description: issue.body,
        labels: issue.labels.join(","),
      }),
    );
  }

  /** False when this GitLab won't make the link, which on the free tier is any but "relates to". */
  private async link(n: number, to: TicketId, type: string): Promise<boolean> {
    const path = /^gitlab:(.+)$/i.exec(to.tracker)?.[1];
    if (!path) return false;
    const query = `target_project_id=${encodeURIComponent(path)}&target_issue_iid=${String(to.number)}&link_type=${type}`;
    try {
      await this.gl.request("POST", `${this.issuePath(n)}/links?${query}`);
      return true;
    } catch (err) {
      if (!(err instanceof GitLabError)) throw err;
      // Already linked.
      if (err.status === 409) return type === "relates_to";
      if ([400, 403, 404, 422].includes(err.status)) return false;
      throw err;
    }
  }

  async addBlocker(n: number, blocker: TicketId): Promise<boolean> {
    if (await this.link(n, blocker, "is_blocked_by")) return true;
    // Not a blocking link, so it is written down too, but people can follow it in GitLab.
    await this.link(n, blocker, "relates_to");
    return false;
  }

  async addToEpic(epic: number, ticket: TicketId): Promise<boolean> {
    await this.link(epic, ticket, "relates_to");
    return false;
  }

  async ours(): Promise<boolean> {
    type Access = { access_level: number } | null;
    const { permissions: p } = await this.gl.get<{
      permissions?: { project_access?: Access; group_access?: Access };
    }>(this.project);
    const levels = [p?.project_access?.access_level ?? 0, p?.group_access?.access_level ?? 0];
    return Math.max(...levels) >= DEVELOPER;
  }

  private mrPath(n: number): string {
    return `${this.project}/merge_requests/${String(n)}`;
  }

  async openPulls(): Promise<PullRequest[]> {
    const mrs = await this.gl.list<GlMergeRequest>(`${this.project}/merge_requests?state=opened`);
    return mrs.map(toPull).filter((p) => !p.fork);
  }

  async closedPulls(): Promise<PullRequest[]> {
    const mrs = await this.gl.get<GlMergeRequest[]>(
      `${this.project}/merge_requests?state=all&order_by=updated_at&sort=desc&per_page=100`,
    );
    return mrs
      .filter((m) => m.state === "merged" || m.state === "closed")
      .map(toPull)
      .filter((p) => !p.fork);
  }

  async getPull(n: number): Promise<PullRequest> {
    return toPull(await this.gl.get<GlMergeRequest>(this.mrPath(n)));
  }

  async conversation(n: number): Promise<Conversation> {
    const [mr, notes] = await Promise.all([
      this.gl.get<GlMergeRequest>(this.mrPath(n)),
      this.gl.list<GlNote>(`${this.mrPath(n)}/notes?sort=asc&order_by=created_at`),
    ]);
    return toConversation(await this.heard(notes, `!${String(n)}`), mr.web_url);
  }

  async createPull(pull: NewPull): Promise<PullRequest> {
    return createOnce(
      async () =>
        toPull(
          await this.gl.request<GlMergeRequest>("POST", `${this.project}/merge_requests`, {
            source_branch: pull.head,
            target_branch: pull.base,
            // GitLab marks a merge request as a draft by its title.
            title: pull.draft ? `Draft: ${pull.title}` : pull.title,
            description: pull.body,
            remove_source_branch: true,
          }),
        ),
      async () => (await this.openPulls()).find((p) => p.head.ref === pull.head),
    );
  }

  async setPullBody(n: number, body: string): Promise<void> {
    await this.gl.request("PUT", this.mrPath(n), { description: body });
  }

  async commentOnPull(n: number, body: string): Promise<Comment> {
    const mr = await this.gl.get<GlMergeRequest>(this.mrPath(n));
    return toComment(await this.addNote(this.mrPath(n), body), mr.web_url);
  }

  async labelPull(n: number, labels: readonly string[]): Promise<void> {
    await this.gl.request("PUT", this.mrPath(n), labelEdit({ add: labels }));
  }

  pullCi(pull: PullRequest): Promise<CiJob[]> {
    return pullJobs(this.gl, this.project, pull);
  }

  branchCi(branch: string): Promise<CiJob[]> {
    return branchJobs(this.gl, this.project, branch);
  }

  async checkCi(branch: string): Promise<void> {
    await this.branchCi(branch);
  }

  async readFile(path: string): Promise<string | undefined> {
    try {
      const file = await this.gl.get<{ content: string }>(
        `${this.project}/repository/files/${encodeURIComponent(path)}?ref=HEAD`,
      );
      return Buffer.from(file.content, "base64").toString("utf8");
    } catch (err) {
      if (err instanceof GitLabError && err.status === 404) return undefined;
      throw err;
    }
  }

  fileUrl(sha: string, path: string): string {
    return `${this.gl.baseUrl}/${this.path}/-/raw/${sha}/${path}`;
  }
}

/** GitLab takes label changes as comma-separated lists, and ignores removing one that isn't there. */
function labelEdit(change: LabelChange): Record<string, string> {
  const body: Record<string, string> = {};
  if (change.add?.length) body.add_labels = change.add.join(",");
  if (change.remove?.length) body.remove_labels = change.remove.join(",");
  return body;
}
