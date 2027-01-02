import { LABELS } from "../hosts/labels.js";
import type { TicketId } from "../hosts/links.js";
import { isOurs, whyNotOurs, type Sharing } from "../hosts/sharing.js";
import type { Status, TicketStatus } from "../hosts/status.js";
import { once, onlyWriters, WriteAccess, type Act, type TicketHistory } from "../hosts/trust.js";
import type { Comment, Issue, LabelChange, NewIssue, Tracker } from "../hosts/types.js";
import { createOnce, HostError } from "../util/retry.js";
import { fromMarkdown, keepBlocks, splitDoc, toMarkdown, type Doc, type Node } from "./adf.js";

export class JiraError extends HostError {
  override name = "JiraError";
}

type Fetch = typeof fetch;

/** The address of a Jira Cloud site, from what a person typed. */
export function jiraSite(text: string): string {
  const address = /^https?:\/\//i.test(text) ? text : `https://${text}`;
  const url = URL.canParse(address) ? new URL(address) : undefined;
  if (url?.protocol !== "https:" || url.username) {
    throw new Error(
      `JIRA_URL must be your Jira site's address, such as https://acme.atlassian.net, not "${text}"`,
    );
  }
  return url.origin;
}

/** A small client for Jira Cloud's REST API, signed in with an account's email and API token. */
export class Jira {
  private readonly auth: string;

  constructor(
    /** The site, such as `https://acme.atlassian.net`. */
    readonly site: string,
    email: string,
    token: string,
    private readonly fetchFn: Fetch = fetch,
  ) {
    this.auth = `Basic ${Buffer.from(`${email}:${token}`).toString("base64")}`;
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.fetchFn(`${this.site}/rest/api/3${path}`, {
      method,
      headers: {
        authorization: this.auth,
        accept: "application/json",
        "user-agent": "ash",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    // Jira can treat a refused sign-in as a visitor's, who finds nothing wherever they look.
    const refused = /AUTHENTICATED_FAILED|AUTHENTICATION_DENIED/.test(
      res.headers.get("x-seraph-loginreason") ?? "",
    );
    if (res.status === 401 || refused) {
      throw new JiraError(
        401,
        `${this.site} refused Ash's sign-in: check JIRA_EMAIL, and that JIRA_API_TOKEN is a token without scopes that hasn't expired`,
      );
    }
    if (!res.ok) {
      throw new JiraError(
        res.status,
        `Jira ${method} ${path.replace(/\?.*$/, "")} failed with ${String(res.status)}: ${reasonIn(text)}`,
      );
    }
    return (text ? JSON.parse(text) : undefined) as T;
  }

  get<T>(path: string): Promise<T> {
    return this.request<T>("GET", path);
  }

  /** Every item of a list that Jira gives in pages. */
  async list<T>(path: string, key: string): Promise<T[]> {
    const all: T[] = [];
    for (;;) {
      const join = path.includes("?") ? "&" : "?";
      const page = await this.get<Record<string, unknown> & { total?: number }>(
        `${path}${join}startAt=${String(all.length)}&maxResults=100`,
      );
      const items = (page[key] ?? []) as T[];
      all.push(...items);
      if (!items.length || all.length >= (page.total ?? 0)) return all;
    }
  }
}

/** Jira's own words for what went wrong. */
function reasonIn(text: string): string {
  try {
    const { errorMessages = [], errors = {} } = JSON.parse(text) as {
      errorMessages?: string[];
      errors?: Record<string, string>;
    };
    const said = [...errorMessages, ...Object.entries(errors).map(([k, v]) => `${k}: ${v}`)];
    if (said.length) return said.join("; ");
  } catch {
    // Such as a gateway's own error page.
  }
  return text.slice(0, 500);
}

interface JiraUser {
  accountId: string;
  displayName?: string;
  emailAddress?: string | null;
  active?: boolean;
  /** `atlassian` for a person, `app`, or `customer` for someone who only uses a help desk. */
  accountType?: string;
}

interface JiraIssue {
  id: string;
  key: string;
  fields: {
    summary?: string;
    description?: Node | null;
    status?: { name: string; statusCategory: { key: string } };
    resolution?: { name: string } | null;
    labels?: string[];
    assignee?: JiraUser | null;
    parent?: { key: string };
    created?: string;
    creator?: JiraUser | null;
    issuelinks?: JiraLink[];
  };
}

interface JiraLink {
  type: { name: string; inward: string; outward: string };
  inwardIssue?: JiraIssue;
  outwardIssue?: JiraIssue;
}

interface JiraComment {
  id: string;
  body?: Node | null;
  created: string;
  author?: JiraUser | null;
}

interface JiraChange {
  created: string;
  author?: JiraUser | null;
  items: { field: string; fromString?: string | null; toString?: string | null }[];
}

interface JiraStatus {
  name: string;
  statusCategory: { key: string };
}

const toStatus = (id: string, s: JiraStatus): Status => ({
  id,
  name: s.name,
  stage:
    s.statusCategory.key === "done"
      ? "closed"
      : s.statusCategory.key === "indeterminate"
        ? "started"
        : "before",
});

interface IssueType {
  id: string;
  name: string;
  hierarchyLevel?: number;
  subtask?: boolean;
}

const FIELDS = "summary,description,status,resolution,labels,assignee";

/**
 * The most a comment holds, under the 32,767 Atlassian names. The rest goes in
 * comments that start with this marker.
 */
const COMMENT_LIMIT = 31_000;
const MORE = "ash:more";
const MORE_MARKER = `<!-- ${MORE} -->`;

/** How long a change can take to show in Jira's search, give or take. */
const SETTLING_MS = 10 * 60_000;

/** Jira writes `+0000` and the reader's own time zone. Ash compares times as text. */
const isoTime = (at: string): string =>
  new Date(at.replace(/([+-]\d\d)(\d\d)$/, "$1:$2")).toISOString();

const keyParts = (key: string): { project: string; number: number } => {
  const [, project = "", digits = "0"] = /^(.+)-(\d+)$/.exec(key) ?? [];
  return { project: project.toUpperCase(), number: Number(digits) };
};

/** A label can't have spaces in Jira. */
const labelName = (name: string): string => name.trim().replace(/\s+/g, "-");

const NOT_DONE = /won.?t (do|fix)|cancell?ed|declined|rejected|cannot reproduce|not planned/i;

const reasonClosed = (f: JiraIssue["fields"]): string | null => {
  const said = `${f.resolution?.name ?? ""} ${f.status?.name ?? ""}`;
  return /duplicate/i.test(said) ? "duplicate" : NOT_DONE.test(said) ? "not_planned" : null;
};

/** The link that says one ticket blocks another. Its name can be changed, and its words translated. */
const blocks = (t: { name: string; inward: string }): boolean =>
  /^block(s|er|ing)?$/i.test(t.name) || /^is blocked by$/i.test(t.inward);

/**
 * A Jira project as Ash's tracker. Tickets are its issues, numbered as Jira
 * numbers them, so `ASH-12` is ticket 12. Code lives on a GitHub or GitLab
 * forge, paired with the project.
 */
export class JiraTracker implements Tracker {
  readonly kind = "jira";
  readonly name: string;
  /** Issues Ash changed lately, by id, for its searches to read afresh. */
  private readonly changed = new Map<number, number>();
  private readonly me: () => Promise<JiraUser>;
  private readonly types: () => Promise<IssueType[]>;
  private readonly blocking: () => Promise<string | undefined>;
  private readonly canAsk: () => Promise<void>;
  private readonly access: WriteAccess;

  constructor(
    private readonly jira: Jira,
    /** The project's key, such as `ASH`. */
    readonly project: string,
    private readonly log: (line: string) => void = () => undefined,
    private readonly sharing?: Sharing,
  ) {
    this.project = project.toUpperCase();
    this.name = `jira:${this.project}`;
    this.me = once(() => jira.get<JiraUser>("/myself"));
    this.types = once(() =>
      jira.list<IssueType>(`/issue/createmeta/${this.project}/issuetypes`, "issueTypes"),
    );
    this.blocking = once(async () => {
      const { issueLinkTypes } = await jira.get<{
        issueLinkTypes: { name: string; inward: string }[];
      }>("/issueLinkType");
      return issueLinkTypes.find(blocks)?.name;
    });
    // Without this permission Jira may find nobody, which would look like nobody can write.
    this.canAsk = once(() => this.need(["ADMINISTER_PROJECTS"]));
    this.access = new WriteAccess(async (accountId) => {
      await this.canAsk();
      const query = new URLSearchParams({
        accountId,
        permissions: "EDIT_ISSUES",
        projectKey: this.project,
      });
      const found = await jira.get<JiraUser[]>(`/user/permission/search?${query.toString()}`);
      return found.some((u) => u.accountId === accountId);
    });
  }

  ticketName(n: number): string {
    return `${this.project}-${String(n)}`;
  }

  branchKey(n: number): string {
    return this.ticketName(n).toLowerCase();
  }

  closingLine(n: number): string {
    return `Closes ${this.ticketName(n)}`;
  }

  /** Throws if Ash's account lacks any of these in the project. */
  private async need(permissions: readonly string[]): Promise<void> {
    const have = await this.permissions(permissions);
    const missing = permissions.filter((p) => !have.has(p));
    if (missing.length) {
      throw new JiraError(
        403,
        `Ash's Jira account needs more permission in the project ${this.project}: ${missing
          .map((p) => WHY[p] ?? p)
          .join(", ")}`,
      );
    }
  }

  private async permissions(names: readonly string[]): Promise<Set<string>> {
    // Jira's own administrators may ask about any project.
    const query = new URLSearchParams({
      projectKey: this.project,
      permissions: [...names, "ADMINISTER"].join(","),
    });
    const { permissions } = await this.jira.get<{
      permissions: Record<string, { havePermission: boolean }>;
    }>(`/mypermissions?${query.toString()}`);
    const have = new Set(names.filter((p) => permissions[p]?.havePermission));
    if (permissions.ADMINISTER?.havePermission && names.includes("ADMINISTER_PROJECTS"))
      have.add("ADMINISTER_PROJECTS");
    return have;
  }

  async checkAccess(): Promise<void> {
    await this.me();
    await this.need(Object.keys(WHY));
  }

  async ours(): Promise<boolean> {
    return (await this.permissions(["EDIT_ISSUES"])).has("EDIT_ISSUES");
  }

  /** Whether someone can write: a person who can edit the project's tickets, or Ash itself. */
  private readonly who = (
    user: JiraUser | null | undefined,
  ): { name: string; canWrite: boolean | Promise<boolean> } => ({
    name: user ? (user.displayName ?? user.accountId) : "someone not signed in",
    canWrite:
      user?.active === true &&
      user.accountType === "atlassian" &&
      this.me().then((me) => me.accountId === user.accountId || this.access.has(user.accountId)),
  });

  private async act(at: string, user: JiraUser | null | undefined): Promise<Act> {
    const { name, canWrite } = this.who(user);
    return { at: isoTime(at), by: name, canWrite: await canWrite };
  }

  private toIssue(i: JiraIssue): Issue {
    const { project, number } = keyParts(i.key);
    const f = i.fields;
    const closed = f.status?.statusCategory.key === "done";
    return {
      number,
      title: f.summary ?? "",
      body: toMarkdown(f.description),
      state: closed ? "closed" : "open",
      html_url: `${this.jira.site}/browse/${i.key}`,
      labels: (f.labels ?? []).map((name) => ({ name })),
      state_reason: closed ? reasonClosed(f) : null,
      assignees: f.assignee ? [{ login: f.assignee.displayName ?? f.assignee.accountId }] : [],
      ...(project === this.project ? {} : { tracker: `jira:${project}` }),
    };
  }

  private async raw(n: number, fields = FIELDS): Promise<JiraIssue> {
    const name = this.ticketName(n);
    const issue = await this.jira.get<JiraIssue>(`/issue/${name}?fields=${fields}`);
    // Jira still answers to the old name of a ticket that was moved.
    if (issue.key.toUpperCase() !== name) {
      throw new JiraError(404, `${name} has moved: it is ${issue.key} now`);
    }
    // With none of the fields it was asked for, Jira leaves them all out.
    return { ...issue, fields: (issue as Partial<JiraIssue>).fields ?? {} };
  }

  async getIssue(n: number): Promise<Issue> {
    return this.toIssue(await this.raw(n));
  }

  private rawComments(n: number): Promise<JiraComment[]> {
    return this.jira.list<JiraComment>(
      `/issue/${this.ticketName(n)}/comment?orderBy=created`,
      "comments",
    );
  }

  private toComment(n: number, c: JiraComment): Comment {
    return {
      id: c.id,
      body: toMarkdown(c.body),
      created_at: isoTime(c.created),
      html_url: `${this.jira.site}/browse/${this.ticketName(n)}?focusedCommentId=${c.id}`,
      user: c.author ? { login: c.author.displayName ?? c.author.accountId } : null,
    };
  }

  async listComments(n: number): Promise<Comment[]> {
    const kept = await onlyWriters(
      await this.rawComments(n),
      (c) => this.who(c.author),
      this.ticketName(n),
      this.log,
    );
    const all: { by: string | undefined; comment: Comment }[] = [];
    for (const c of kept.sort((a, b) => isoTime(a.created).localeCompare(isoTime(b.created)))) {
      const comment = this.toComment(n, c);
      const by = c.author?.accountId;
      const before = all.findLast((x) => x.by === by)?.comment;
      if (before && comment.body?.startsWith(MORE_MARKER))
        before.body = `${before.body ?? ""}\n\n${comment.body.slice(MORE_MARKER.length).trim()}`;
      else all.push({ by, comment });
    }
    return all.map((x) => x.comment);
  }

  async history(n: number): Promise<TicketHistory> {
    const { fields } = await this.raw(n, "created,creator");
    const changes = await this.jira.list<JiraChange>(
      `/issue/${this.ticketName(n)}/changelog`,
      "values",
    );
    changes.sort((a, b) => isoTime(a.created).localeCompare(isoTime(b.created)));
    const atCreation = (): Promise<Act> => this.act(fields.created ?? "", fields.creator);
    const last = (field: string): Promise<Act> => {
      const change = changes.findLast((c) => c.items.some((i) => i.field === field));
      return change ? this.act(change.created, change.author) : atCreation();
    };
    const hasGo = (labels: string | null | undefined): boolean =>
      (labels ?? "").split(/\s+/).includes(LABELS.go);
    const released = changes.filter((c) =>
      c.items.some(
        (i) =>
          i.field === "labels" &&
          // Every object has a toString, so only Jira's own counts.
          hasGo(typeof i.toString === "string" ? i.toString : null) &&
          !hasGo(i.fromString),
      ),
    );
    return {
      // Labels a ticket was created with have no change of their own.
      released: released.length
        ? await Promise.all(released.map((c) => this.act(c.created, c.author)))
        : [await atCreation()],
      written: [await last("summary"), await last("description")],
    };
  }

  async addComment(n: number, body: string): Promise<Comment> {
    let first: Comment | undefined;
    for (const doc of splitDoc(fromMarkdown(body), COMMENT_LIMIT, MORE)) {
      const made = this.toComment(n, await this.addOne(n, doc));
      first ??= made;
    }
    if (!first) throw new Error("the comment is empty");
    return first;
  }

  private addOne(n: number, doc: Doc): Promise<JiraComment> {
    const from = Date.now() - 60_000;
    const text = toMarkdown(doc);
    return createOnce(
      () =>
        this.jira.request<JiraComment>("POST", `/issue/${this.ticketName(n)}/comment`, {
          body: doc,
        }),
      async () =>
        (await this.rawComments(n)).findLast(
          (c) => Date.parse(isoTime(c.created)) > from && toMarkdown(c.body) === text,
        ),
    );
  }

  /** Jira makes labels as they are used, and gives them no colour or description. */
  ensureLabels(): Promise<void> {
    return Promise.resolve();
  }

  async setLabels(n: number, change: LabelChange): Promise<void> {
    const labels = [
      ...(change.remove ?? []).map((l) => ({ remove: labelName(l) })),
      ...(change.add ?? []).map((l) => ({ add: labelName(l) })),
    ];
    if (labels.length) await this.edit(n, { update: { labels } });
  }

  /** The choices are the moves the project's workflow allows from where the ticket is. */
  async status(n: number): Promise<TicketStatus> {
    const { id, fields } = await this.raw(n, "status");
    const path = `/issue/${this.ticketName(n)}/transitions`;
    const { transitions } = await this.jira.get<{ transitions: { id: string; to: JiraStatus }[] }>(
      path,
    );
    return {
      now: fields.status ? toStatus("", fields.status) : undefined,
      choices: transitions.map((t) => toStatus(t.id, t.to)),
      move: async (to) => {
        await this.jira.request("POST", path, { transition: { id: to.id } });
        this.noteChange(id);
      },
    };
  }

  private async edit(n: number, change: object): Promise<void> {
    const issue = await this.jira.request<{ id?: string } | undefined>(
      "PUT",
      `/issue/${this.ticketName(n)}?returnIssue=true`,
      change,
    );
    if (issue?.id) this.noteChange(issue.id);
  }

  private noteChange(id: string): void {
    this.changed.delete(Number(id));
    this.changed.set(Number(id), Date.now());
  }

  /** Jira's search can lag behind changes, so it is told which of them to look up. It takes 50. */
  private lately(): number[] {
    for (const [id, at] of this.changed) if (at < Date.now() - SETTLING_MS) this.changed.delete(id);
    return [...this.changed.keys()].slice(-50);
  }

  private async search(jql: string): Promise<Issue[]> {
    const all: Issue[] = [];
    const query = new URLSearchParams({ jql, fields: FIELDS, maxResults: "100" });
    for (const id of this.lately()) query.append("reconcileIssues", String(id));
    for (;;) {
      // A GET, so that it can be tried again.
      const page = await this.jira.get<{ issues?: JiraIssue[]; nextPageToken?: string }>(
        `/search/jql?${query.toString()}`,
      );
      all.push(...(page.issues ?? []).map((i) => this.toIssue(i)));
      if (!page.nextPageToken) return all;
      query.set("nextPageToken", page.nextPageToken);
    }
  }

  private find(also: string): Promise<Issue[]> {
    return this.search(`project = "${this.project}"${also} ORDER BY created ASC`);
  }

  async issuesWithLabel(label: string, state: "open" | "closed" = "open"): Promise<Issue[]> {
    const issues = await this.find(
      ` AND labels = ${quoted(labelName(label))} AND statusCategory ${state === "open" ? "!=" : "="} Done`,
    );
    return issues.filter((i) => isOurs(i, this.sharing));
  }

  openIssues(): Promise<Issue[]> {
    return this.find(" AND statusCategory != Done");
  }

  async allIssues(since?: Date): Promise<Issue[]> {
    // Counted back from now, because a date would be read in the account's own time zone.
    const minutes = since ? Math.ceil((Date.now() - since.getTime()) / 60_000) + 1 : 0;
    const issues = await this.find(
      since ? ` AND updated >= "-${String(Math.max(1, minutes))}m"` : "",
    );
    return issues.filter((i) => isOurs(i, this.sharing));
  }

  async assign(n: number, who: string): Promise<string> {
    const user = who === "me" ? await this.me() : await this.person(who);
    await this.jira.request("PUT", `/issue/${this.ticketName(n)}/assignee`, {
      accountId: user.accountId,
    });
    return user.displayName ?? who;
  }

  private async person(who: string): Promise<JiraUser> {
    const query = new URLSearchParams({ project: this.project, query: who });
    const found = await this.jira.get<JiraUser[]>(`/user/assignable/search?${query.toString()}`);
    const same = (a: string | null | undefined): boolean => a?.toLowerCase() === who.toLowerCase();
    const named = found.filter((u) => same(u.displayName) || same(u.emailAddress));
    // People can hide their email address, but Jira still finds them by it.
    const all = named.length || !who.includes("@") ? named : found;
    if (all.length === 1 && all[0]) return all[0];
    throw new JiraError(
      404,
      all.length
        ? `${String(all.length)} people in Jira are called ${who}: use an email address`
        : `Nobody with the name or email ${who} can be assigned tickets in ${this.project}`,
    );
  }

  async createIssue(issue: NewIssue): Promise<Issue> {
    const types = (await this.types()).filter((t) => !t.subtask);
    const at = (level: number): IssueType[] =>
      types.filter((t) => (t.hierarchyLevel ?? 0) === level);
    const plain = at(0);
    const type =
      (issue.labels.includes(LABELS.epic) ? at(1)[0] : undefined) ??
      plain.find((t) => t.name === "Task") ??
      plain[0];
    if (!type) throw new JiraError(404, `${this.project} has no type of issue Ash can create`);
    const made = await this.jira.request<{ id: string; key: string }>("POST", "/issue", {
      fields: {
        project: { key: this.project },
        issuetype: { id: type.id },
        summary: issue.title,
        description: fromMarkdown(issue.body),
        ...(issue.labels.length ? { labels: issue.labels.map(labelName) } : {}),
      },
    });
    this.noteChange(made.id);
    return this.getIssue(keyParts(made.key).number);
  }

  async setBody(n: number, body: string): Promise<void> {
    const { description } = (await this.raw(n, "description")).fields;
    const next = keepBlocks(description, fromMarkdown(body));
    if (JSON.stringify(next.content) === JSON.stringify(description?.content ?? [])) return;
    await this.edit(n, { fields: { description: next } });
  }

  /** Jira's own name for a ticket, or undefined if it is in another tracker. */
  private identifier(t: TicketId): string | undefined {
    const project = /^jira:(.+)$/i.exec(t.tracker)?.[1];
    return project && `${project.toUpperCase()}-${String(t.number)}`;
  }

  async addBlocker(n: number, blocker: TicketId): Promise<boolean> {
    const name = this.identifier(blocker);
    const type = name && (await this.blocking());
    if (!type) return false;
    // Making the same link twice leaves one.
    await this.jira.request("POST", "/issueLink", {
      type: { name: type },
      inwardIssue: { key: name },
      outwardIssue: { key: this.ticketName(n) },
    });
    return true;
  }

  async addToEpic(epic: number, ticket: TicketId): Promise<boolean> {
    const name = this.identifier(ticket);
    if (!name) return false;
    try {
      const child = await this.jira.request<{ id?: string } | undefined>(
        "PUT",
        `/issue/${name}?returnIssue=true`,
        { fields: { parent: { key: this.ticketName(epic) } } },
      );
      if (child?.id) this.noteChange(child.id);
      return true;
    } catch (err) {
      // Only an epic can hold tickets, and some projects can't hold another's.
      if (err instanceof JiraError && err.status === 400) return false;
      throw err;
    }
  }

  async parentIssue(n: number): Promise<Issue | undefined> {
    const key = (await this.raw(n, "parent")).fields.parent?.key;
    if (!key) return undefined;
    return this.toIssue(await this.jira.get<JiraIssue>(`/issue/${key}?fields=${FIELDS}`));
  }

  subIssues(n: number): Promise<Issue[]> {
    return this.search(`parent = ${this.ticketName(n)} ORDER BY created ASC`);
  }

  /** Issues that block this one, in any project Ash's account can see. */
  async blockedBy(n: number): Promise<Issue[]> {
    const links = (await this.raw(n, "issuelinks")).fields.issuelinks ?? [];
    return links.flatMap((l) =>
      blocks(l.type) && l.inwardIssue ? [this.toIssue(l.inwardIssue)] : [],
    );
  }

  async linksNote(): Promise<string> {
    return (await this.blocking())
      ? "Jira's own blocks links and epics, across projects too where Jira allows it"
      : "Jira's epics. This site has no link type called Blocks, so Ash reads what blocks a ticket from its description";
  }

  whyNotOurs(issue: Issue): string | undefined {
    return whyNotOurs(issue, this.sharing, this.name);
  }
}

/** What a run needs, as Jira calls it on its settings pages. */
const WHY: Record<string, string> = {
  BROWSE_PROJECTS: "Browse projects",
  EDIT_ISSUES: "Edit issues",
  ADD_COMMENTS: "Add comments",
  ADMINISTER_PROJECTS: "Administer projects, to see who else can edit tickets",
};

const quoted = (text: string): string => `"${text.replace(/["\\]/g, "\\$&")}"`;
