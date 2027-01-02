import { LABELS } from "../hosts/labels.js";
import type { TicketId } from "../hosts/links.js";
import { isOurs, whyNotOurs, type Sharing } from "../hosts/sharing.js";
import type { Status, TicketStatus } from "../hosts/status.js";
import { once, onlyWriters, type Act, type TicketHistory } from "../hosts/trust.js";
import type { Comment, Issue, LabelChange, NewIssue, Tracker } from "../hosts/types.js";
import { createOnce, sameComment } from "../util/retry.js";
import { AzureAccess } from "./access.js";
import { AZURE_URL } from "./address.js";
import { AzureError, nameOf, type AzureDevOps, type AzureUser, type Patch } from "./client.js";
import { fromWorkItem, toWorkItem } from "./markdown.js";

const DESCRIPTION = "System.Description";
/** The other long texts a person can write a ticket in, and the heading Ash puts over each. */
const MORE_TEXT: Readonly<Record<string, string>> = {
  "Microsoft.VSTS.TCM.ReproSteps": "Repro steps",
  "Microsoft.VSTS.Common.AcceptanceCriteria": "Acceptance criteria",
};

const FIELDS = [
  "System.TeamProject",
  "System.WorkItemType",
  "System.Title",
  "System.State",
  "System.Reason",
  "System.Tags",
  "System.AssignedTo",
  DESCRIPTION,
  ...Object.keys(MORE_TEXT),
];

/** The version of the API that says which texts are Markdown. */
const ITEMS = "api-version=7.2-preview.3";
const COMMENTS = "api-version=7.2-preview.4";

const PARENT = "System.LinkTypes.Hierarchy-Reverse";
const CHILD = "System.LinkTypes.Hierarchy-Forward";
const PREDECESSOR = "System.LinkTypes.Dependency-Reverse";

interface WorkItem {
  id: number;
  rev: number;
  fields: Record<string, unknown>;
  multilineFieldsFormat?: Record<string, string>;
  relations?: { rel: string; url: string }[];
}

interface WorkItemComment {
  id: number;
  text?: string;
  format?: string;
  createdBy?: AzureUser | null;
  createdDate: string;
  isDeleted?: boolean;
}

interface Update {
  revisedBy?: AzureUser;
  revisedDate: string;
  fields?: Record<string, { oldValue?: unknown; newValue?: unknown }>;
}

interface WorkItemType {
  name: string;
  states?: { name: string; category: string }[];
}

const STAGES: Readonly<Record<string, Status["stage"]>> = {
  Proposed: "before",
  InProgress: "started",
  Resolved: "started",
  Completed: "closed",
  Removed: "closed",
};

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const tagsIn = (value: unknown): string[] =>
  text(value)
    .split(";")
    .map((t) => t.trim())
    .filter(Boolean);
/** A tag can't hold the characters that come between tags. */
const tagName = (name: string): string => name.trim().replace(/[;,]+/g, "-");
/** Tags are the same whatever their capitals. */
const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
const quoted = (value: string): string => `'${value.replaceAll("'", "''")}'`;
const field = (name: string, value: unknown): Patch => ({
  op: "add",
  path: `/fields/${name}`,
  value,
});
const markdown = (name: string, value: string): Patch[] => [
  field(name, toWorkItem(value)),
  { op: "add", path: `/multilineFieldsFormat/${name}`, value: "Markdown" },
];

const descriptionOf = (i: WorkItem): string =>
  fromWorkItem(text(i.fields[DESCRIPTION]), i.multilineFieldsFormat?.[DESCRIPTION]);

/** What people wrote outside the description, as more of it. */
const moreText = (i: WorkItem): string =>
  Object.entries(MORE_TEXT)
    .map(([name, heading]) => {
      const more = fromWorkItem(text(i.fields[name]), i.multilineFieldsFormat?.[name]);
      return more ? `\n\n## ${heading}\n\n${more}` : "";
    })
    .join("");

const reasonClosed = (i: WorkItem, category: string | undefined): string | null => {
  const said = `${text(i.fields["System.Reason"])} ${text(i.fields["System.State"])}`;
  if (/duplicate/i.test(said)) return "duplicate";
  return category === "Removed" ||
    /won.?t (do|fix)|cannot reproduce|as designed|cancell?ed|rejected|cut|obsolete/i.test(said)
    ? "not_planned"
    : null;
};

export interface BoardsOptions {
  /** The code is in Azure DevOps too, in the same organisation. Elsewhere, `#12` would mean something else. */
  codeHere: boolean;
  log?: (line: string) => void;
  sharing?: Sharing | undefined;
}

/**
 * The work items of an Azure DevOps project as Ash's tracker. They are numbered
 * across the organisation. Code can be in Azure Repos or on another forge.
 */
export class AzureBoards implements Tracker {
  readonly kind = "azure";
  readonly name: string;
  private readonly project: string;
  private readonly log: (line: string) => void;
  private readonly access: AzureAccess;
  /** The types of work item each project has, by the project's name. */
  private readonly types = new Map<string, () => Promise<WorkItemType[]>>();

  constructor(
    private readonly api: AzureDevOps,
    /** `organisation/project`. */
    readonly path: string,
    private readonly opts: BoardsOptions,
  ) {
    this.name = `azure:${path}`;
    this.project = path.slice(path.indexOf("/") + 1);
    this.log = opts.log ?? (() => undefined);
    const area = once(async () => {
      const { identifier } = await api.get<{ identifier: string }>(
        `/${this.project}/_apis/wit/classificationnodes/areas`,
      );
      return [`vstfs:///Classification/Node/${identifier}`];
    });
    this.access = new AzureAccess(api, {
      namespace: "83e28ad4-2d72-4ceb-97b0-c7726d5502c3",
      name: "WORK_ITEM_WRITE",
      label: "Edit work items in this node",
      where: `the work items of ${decodeURIComponent(path)}`,
      tokens: area,
    });
  }

  ticketName(n: number): string {
    return `${this.opts.codeHere ? "#" : "AB#"}${String(n)}`;
  }

  branchKey(n: number): string {
    return `${this.opts.codeHere ? "" : "ab-"}${String(n)}`;
  }

  closingLine(n: number): string {
    return `${this.opts.codeHere ? "Closes" : "Fixes"} ${this.ticketName(n)}`;
  }

  async checkAccess(): Promise<void> {
    await this.access.check();
  }

  ours(): Promise<boolean> {
    return this.access.ours();
  }

  private typesIn(project: string): Promise<WorkItemType[]> {
    let types = this.types.get(project);
    if (!types) {
      types = once(() => this.api.list<WorkItemType>(`/${project}/_apis/wit/workitemtypes`));
      this.types.set(project, types);
    }
    return types();
  }

  private async statesOf(i: WorkItem): Promise<{ name: string; category: string }[]> {
    const types = await this.typesIn(encodeURIComponent(text(i.fields["System.TeamProject"])));
    return types.find((t) => t.name === i.fields["System.WorkItemType"])?.states ?? [];
  }

  private async toIssue(i: WorkItem): Promise<Issue> {
    const project = encodeURIComponent(text(i.fields["System.TeamProject"]));
    const category = (await this.statesOf(i)).find(
      (s) => s.name === i.fields["System.State"],
    )?.category;
    const closed = STAGES[category ?? ""] === "closed";
    const assignee = i.fields["System.AssignedTo"] as AzureUser | undefined;
    return {
      number: i.id,
      title: text(i.fields["System.Title"]),
      body: `${descriptionOf(i)}${moreText(i)}`.trim(),
      state: closed ? "closed" : "open",
      html_url: this.pageOf(i.id, project),
      labels: tagsIn(i.fields["System.Tags"]).map((name) => ({ name })),
      state_reason: closed ? reasonClosed(i, category) : null,
      assignees: assignee ? [{ login: nameOf(assignee) }] : [],
      ...(same(project, this.project)
        ? {}
        : { tracker: `azure:${this.api.organisation}/${project}` }),
    };
  }

  private pageOf(n: number, project = this.project): string {
    return `${AZURE_URL}/${this.api.organisation}/${project}/_workitems/edit/${String(n)}`;
  }

  /** One work item whole, which is the only way to get its links. */
  private async raw(n: number): Promise<WorkItem> {
    const item = await this.api.get<WorkItem>(
      `/_apis/wit/workitems/${String(n)}?$expand=relations&${ITEMS}`,
    );
    const project = text(item.fields["System.TeamProject"]);
    // Any project of the organisation can have this number.
    if (!same(encodeURIComponent(project), this.project)) {
      throw new AzureError(
        404,
        `Work item ${String(n)} is in the project ${project}, not ${decodeURIComponent(this.project)}`,
      );
    }
    return item;
  }

  async getIssue(n: number): Promise<Issue> {
    return this.toIssue(await this.raw(n));
  }

  /** Work items from any project of the organisation, in this order. Leaves out any Ash can't see. */
  private async many(ids: readonly number[]): Promise<Issue[]> {
    const all: Issue[] = [];
    for (let at = 0; at < ids.length; at += 200) {
      const some = ids.slice(at, at + 200).join(",");
      const items = await this.api.list<WorkItem | null>(
        `/_apis/wit/workitems?ids=${some}&fields=${FIELDS.join(",")}&errorPolicy=omit&${ITEMS}`,
      );
      for (const i of items) if (i) all.push(await this.toIssue(i));
    }
    return all;
  }

  /** The project's work items that match, oldest first. */
  private async find(also: string): Promise<Issue[]> {
    const ids: number[] = [];
    const size = 10_000;
    for (;;) {
      const { workItems } = await this.api.request<{ workItems: { id: number }[] }>(
        "POST",
        `/${this.project}/_apis/wit/wiql?timePrecision=true&$top=${String(size)}`,
        {
          query: `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.Id] > ${String(ids.at(-1) ?? 0)}${also} ORDER BY [System.Id]`,
        },
      );
      ids.push(...workItems.map((w) => w.id));
      if (workItems.length < size) return this.many(ids);
    }
  }

  async issuesWithLabel(label: string, state: "open" | "closed" = "open"): Promise<Issue[]> {
    const tag = tagName(label);
    const issues = await this.find(` AND [System.Tags] CONTAINS ${quoted(tag)}`);
    return issues.filter(
      (i) =>
        i.state === state &&
        i.labels.some((l) => same(l.name, tag)) &&
        isOurs(i, this.opts.sharing),
    );
  }

  async openIssues(): Promise<Issue[]> {
    // The same word can mean done for one type of work item and under way for another.
    const done = new Map<string, boolean>();
    for (const { name, category } of (await this.typesIn(this.project)).flatMap(
      (t) => t.states ?? [],
    ))
      done.set(name, STAGES[category] === "closed" && (done.get(name) ?? true));
    const closed = [...done].flatMap(([name, always]) => (always ? [quoted(name)] : []));
    const issues = await this.find(
      closed.length ? ` AND [System.State] NOT IN (${closed.join(", ")})` : "",
    );
    return issues.filter((i) => i.state === "open");
  }

  async allIssues(since?: Date): Promise<Issue[]> {
    const issues = await this.find(
      since ? ` AND [System.ChangedDate] >= ${quoted(since.toISOString())}` : "",
    );
    return issues.filter((i) => isOurs(i, this.opts.sharing));
  }

  private commentsPath(n: number): string {
    return `/${this.project}/_apis/wit/workItems/${String(n)}/comments`;
  }

  private async rawComments(n: number): Promise<WorkItemComment[]> {
    const all: WorkItemComment[] = [];
    let next = "";
    for (;;) {
      const page = await this.api.get<{
        comments?: WorkItemComment[];
        continuationToken?: string | null;
      }>(`${this.commentsPath(n)}?order=asc&$top=200${next}&${COMMENTS}`);
      all.push(...(page.comments ?? []));
      if (!page.continuationToken) return all.filter((c) => !c.isDeleted);
      next = `&continuationToken=${encodeURIComponent(page.continuationToken)}`;
    }
  }

  private toComment(n: number, c: WorkItemComment): Comment {
    return {
      id: c.id,
      body: fromWorkItem(c.text, c.format),
      created_at: c.createdDate,
      html_url: `${this.pageOf(n)}#${String(c.id)}`,
      user: c.createdBy ? { login: nameOf(c.createdBy) } : null,
    };
  }

  async listComments(n: number): Promise<Comment[]> {
    const kept = await onlyWriters(
      await this.rawComments(n),
      (c) => this.access.who(c.createdBy),
      `${this.name}#${String(n)}`,
      this.log,
    );
    return kept
      .map((c) => this.toComment(n, c))
      .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  }

  async addComment(n: number, body: string): Promise<Comment> {
    const from = Date.now();
    return createOnce(
      async () =>
        this.toComment(
          n,
          await this.api.request<WorkItemComment>(
            "POST",
            // 0 is Markdown.
            `${this.commentsPath(n)}?format=0&${COMMENTS}`,
            { text: toWorkItem(body) },
          ),
        ),
      async () =>
        sameComment(
          (await this.rawComments(n)).map((c) => this.toComment(n, c)),
          body,
          from,
        ),
    );
  }

  async history(n: number): Promise<TicketHistory> {
    const updates = await this.api.all<Update>(
      `/${this.project}/_apis/wit/workItems/${String(n)}/updates`,
      200,
    );
    const released: Act[] = [];
    const written = new Map<string, { at: string; by: AzureUser | undefined }>();
    const hasGo = (tags: unknown): boolean => tagsIn(tags).some((t) => same(t, LABELS.go));
    let by: AzureUser | undefined;
    for (const { fields = {}, revisedBy, revisedDate } of updates) {
      // An update names who made it only when that isn't who made the one before.
      const changedBy = fields["System.ChangedBy"]?.newValue;
      if (changedBy !== undefined)
        by = typeof changedBy === "object" ? (changedBy as AzureUser) : undefined;
      else by ??= revisedBy;
      // `revisedDate` is when the next update came, which for the last is the year 9999.
      const at = text(fields["System.ChangedDate"]?.newValue) || revisedDate;
      const tags = fields["System.Tags"];
      if (tags && hasGo(tags.newValue) && !hasGo(tags.oldValue))
        released.push(await this.access.act(at, by));
      for (const name of ["System.Title", DESCRIPTION, ...Object.keys(MORE_TEXT)])
        if (fields[name]) written.set(name, { at, by });
    }
    return {
      released,
      written: await Promise.all([...written.values()].map((w) => this.access.act(w.at, w.by))),
    };
  }

  private patch(n: number, changes: readonly Patch[]): Promise<WorkItem> {
    return this.api.request<WorkItem>(
      "PATCH",
      `/_apis/wit/workitems/${String(n)}?${ITEMS}`,
      changes,
    );
  }

  /** Azure DevOps makes tags as they are used, and gives them no description. */
  ensureLabels(): Promise<void> {
    return Promise.resolve();
  }

  async setLabels(n: number, change: LabelChange): Promise<void> {
    const add = (change.add ?? []).map(tagName);
    const remove = (change.remove ?? []).map(tagName);
    for (let tries = 0; ; tries += 1) {
      const { rev, fields } = await this.raw(n);
      const before = tagsIn(fields["System.Tags"]);
      const has = (all: readonly string[], tag: string): boolean => all.some((t) => same(t, tag));
      const after = before.filter((t) => !has(remove, t));
      for (const tag of add) if (!has(after, tag)) after.push(tag);
      if (after.join(";") === before.join(";")) return;
      try {
        await this.patch(n, [
          // All the tags are one text, so a change someone else made meanwhile would be lost.
          { op: "test", path: "/rev", value: rev },
          { op: "replace", path: "/fields/System.Tags", value: after.join("; ") },
        ]);
        return;
      } catch (err) {
        if (
          !(err instanceof AzureError && (err.status === 409 || err.status === 412)) ||
          tries >= 4
        )
          throw err;
      }
    }
  }

  async status(n: number): Promise<TicketStatus> {
    const item = await this.raw(n);
    const choices = (await this.statesOf(item)).map((s): Status => ({
      id: s.name,
      name: s.name,
      stage: STAGES[s.category] ?? "before",
    }));
    return {
      now: choices.find((s) => s.name === item.fields["System.State"]),
      choices,
      move: async (to) => {
        await this.patch(n, [field("System.State", to.name)]);
      },
    };
  }

  async assign(n: number, who: string): Promise<string> {
    const me = who === "me" ? await this.api.me() : undefined;
    const name = me ? (me.uniqueName ?? me.displayName ?? "") : who;
    const { fields } = await this.patch(n, [field("System.AssignedTo", name)]);
    const assigned = fields["System.AssignedTo"] as AzureUser | undefined;
    if (!assigned) throw new Error(`Azure DevOps didn't assign ${name}`);
    return nameOf(assigned);
  }

  async setBody(n: number, body: string): Promise<void> {
    const item = await this.raw(n);
    const more = moreText(item);
    // Those parts have fields of their own, where they stay.
    const description = (more ? body.replace(more, () => "") : body).trim();
    if (description !== descriptionOf(item).trim())
      await this.patch(n, markdown(DESCRIPTION, description));
  }

  /** What this project calls its epics, and its stories, issues or whatever it plans work in. */
  private async typeFor(epic: boolean): Promise<string> {
    const category = epic ? "Microsoft.EpicCategory" : "Microsoft.RequirementCategory";
    const { defaultWorkItemType } = await this.api.get<{ defaultWorkItemType: { name: string } }>(
      `/${this.project}/_apis/wit/workitemtypecategories/${category}`,
    );
    return defaultWorkItemType.name;
  }

  async createIssue(issue: NewIssue): Promise<Issue> {
    const type = await this.typeFor(issue.labels.includes(LABELS.epic));
    const tags = issue.labels.map(tagName).join("; ");
    return this.toIssue(
      await this.api.request<WorkItem>(
        "POST",
        `/${this.project}/_apis/wit/workitems/$${encodeURIComponent(type)}?${ITEMS}`,
        [
          field("System.Title", issue.title),
          ...markdown(DESCRIPTION, issue.body),
          ...(tags ? [field("System.Tags", tags)] : []),
        ],
      ),
    );
  }

  /** The numbers of the work items this one links to in one way. */
  private linked(item: WorkItem, rel: string): number[] {
    return (item.relations ?? []).flatMap((r) => {
      const id = r.rel === rel ? /\/workItems\/(\d+)$/i.exec(r.url)?.[1] : undefined;
      return id ? [Number(id)] : [];
    });
  }

  /** Links two work items of this organisation, unless they are linked already. */
  private async link(from: number, rel: string, to: number): Promise<void> {
    const linked = async (): Promise<boolean> =>
      this.linked(await this.anywhere(from), rel).includes(to);
    if (await linked()) return;
    try {
      await this.patch(from, [
        {
          op: "add",
          path: "/relations/-",
          value: {
            rel,
            url: `${AZURE_URL}/${this.api.organisation}/_apis/wit/workItems/${String(to)}`,
          },
        },
      ]);
    } catch (err) {
      // It can have been sent twice, when the first answer got lost.
      if (!(err instanceof AzureError && err.status === 400 && (await linked()))) throw err;
    }
  }

  private anywhere(n: number): Promise<WorkItem> {
    return this.api.get<WorkItem>(`/_apis/wit/workitems/${String(n)}?$expand=relations&${ITEMS}`);
  }

  /** Links work between the projects of an organisation, and no further. */
  private near(t: TicketId): boolean {
    const organisation = /^azure:([^/]+)\//i.exec(t.tracker)?.[1];
    return organisation !== undefined && same(organisation, this.api.organisation);
  }

  async addBlocker(n: number, blocker: TicketId): Promise<boolean> {
    if (!this.near(blocker)) return false;
    await this.link(n, PREDECESSOR, blocker.number);
    return true;
  }

  async addToEpic(epic: number, ticket: TicketId): Promise<boolean> {
    if (!this.near(ticket)) return false;
    // It can be part of one thing only.
    const [parent] = this.linked(await this.anywhere(ticket.number), PARENT);
    if (parent !== undefined) return parent === epic;
    await this.link(ticket.number, PARENT, epic);
    return true;
  }

  async parentIssue(n: number): Promise<Issue | undefined> {
    const [parent] = this.linked(await this.raw(n), PARENT);
    return parent === undefined ? undefined : this.toIssue(await this.anywhere(parent));
  }

  async subIssues(n: number): Promise<Issue[]> {
    return this.many(this.linked(await this.raw(n), CHILD));
  }

  /** Its predecessors, in any project of the organisation. */
  async blockedBy(n: number): Promise<Issue[]> {
    const ids = this.linked(await this.raw(n), PREDECESSOR);
    const found = await this.many(ids);
    const hidden = ids.filter((id) => !found.some((i) => i.number === id));
    return [
      ...found,
      // One that Ash can't see may not be done, so the ticket waits.
      ...hidden.map((number): Issue => ({
        number,
        title: "(Ash can't see it)",
        body: null,
        state: "open",
        html_url: this.pageOf(number),
        labels: [],
      })),
    ];
  }

  linksNote(): Promise<string> {
    return Promise.resolve(
      "Azure Boards' own predecessor and parent links, across the organisation's projects too",
    );
  }

  whyNotOurs(issue: Issue): string | undefined {
    return whyNotOurs(issue, this.opts.sharing, this.name);
  }
}
