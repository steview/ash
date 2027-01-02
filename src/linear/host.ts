import { LABEL_DEFINITIONS, LABELS } from "../hosts/labels.js";
import { onlyWriters, type Act, type TicketHistory } from "../hosts/trust.js";
import { isOurs, whyNotOurs, type Sharing } from "../hosts/sharing.js";
import type { Status, TicketStatus } from "../hosts/status.js";
import type { TicketId } from "../hosts/links.js";
import type { Comment, Issue, LabelChange, NewIssue, Tracker } from "../hosts/types.js";
import { HostError } from "../util/retry.js";

export class LinearError extends HostError {
  override name = "LinearError";
}

type Fetch = typeof fetch;

/** A small client for Linear's GraphQL API, signed in with a personal API key. */
export class Linear {
  constructor(
    private readonly apiKey: string,
    private readonly url = "https://api.linear.app/graphql",
    private readonly fetchFn: Fetch = fetch,
  ) {}

  async query<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const res = await this.fetchFn(this.url, {
      method: "POST",
      headers: {
        // Personal API keys go as they are; OAuth tokens would need "Bearer ".
        authorization: this.apiKey,
        "content-type": "application/json",
        "user-agent": "ash",
      },
      body: JSON.stringify({ query, variables }),
    });
    const text = await res.text();
    let parsed: { data?: T; errors?: { message: string }[] } = {};
    try {
      if (text) parsed = JSON.parse(text) as typeof parsed;
    } catch {
      // Such as a gateway's own error page, which goes in the error below.
    }
    if (!res.ok || parsed.errors?.length || !parsed.data) {
      const detail = parsed.errors?.map((e) => e.message).join("; ") ?? text.slice(0, 500);
      throw new LinearError(
        res.status,
        `Linear request failed with ${String(res.status)}: ${detail}`,
      );
    }
    return parsed.data;
  }
}

interface LnIssue {
  id: string;
  identifier: string;
  number: number;
  title: string;
  description: string | null;
  url: string;
  state: { type: string };
  labels: { nodes: { id: string; name: string }[] };
  assignee?: { displayName: string } | null;
}

interface LnUser {
  displayName: string;
  active: boolean;
  /** An installed application, not a person. */
  app: boolean;
}

/** Who did something. The user is null when it came in from another service, such as Slack or GitHub. */
interface LnBy {
  user: LnUser | null;
  botActor: { name: string | null } | null;
}

interface LnHistory {
  createdAt: string;
  updatedAt: string;
  actor: LnUser | null;
  botActor: LnBy["botActor"];
  addedLabels: { name: string }[] | null;
  updatedDescription: boolean | null;
  toTitle: string | null;
}

interface LnComment extends LnBy {
  id: string;
  body: string;
  createdAt: string;
  url: string;
}

const ISSUE_FIELDS = `id identifier number title description url state { type } labels { nodes { id name } } assignee { displayName }`;
const USER_FIELDS = `{ displayName active app }`;
const COMMENT_FIELDS = `id body createdAt url user ${USER_FIELDS} botActor { name }`;
export const HISTORY_QUERY = `query($id: String!, $after: String) { issue(id: $id) { createdAt creator ${USER_FIELDS} botActor { name } history(first: 100, after: $after) { nodes { createdAt updatedAt actor ${USER_FIELDS} botActor { name } addedLabels { name } updatedDescription toTitle } pageInfo { hasNextPage endCursor } } } }`;
const DONE = ["completed", "canceled", "duplicate"];

interface LnState {
  id: string;
  name: string;
  type: string;
  position: number;
}

const toStatus = (s: LnState): Status => ({
  id: s.id,
  name: s.name,
  stage: DONE.includes(s.type) ? "closed" : s.type === "started" ? "started" : "before",
});

/**
 * Ash marks its own comments with a hidden HTML comment, such as
 * `<!-- ash:plan -->`. Linear's editor may not keep HTML, so in Linear the
 * marker is a small line of text instead, and is turned back on reading.
 */
const HIDDEN_MARKER = /^(\s*)<!-- (ash:[a-z-]+) -->/;
const SHOWN_MARKER = /^(\s*)[_*]{0,2}\\?\[?(ash:[a-z-]+)\]?[_*]{0,2}[ \t]*(?=\n|$)/;

export function showMarker(body: string): string {
  return body.replace(
    HIDDEN_MARKER,
    (_m, space: string, marker: string) => `${space}_[${marker}]_`,
  );
}

export function hideMarker(body: string): string {
  return body.replace(
    SHOWN_MARKER,
    (_m, space: string, marker: string) => `${space}<!-- ${marker} -->`,
  );
}

const toIssue = (i: LnIssue): Issue => ({
  number: i.number,
  title: i.title,
  body: i.description,
  state: DONE.includes(i.state.type) ? "closed" : "open",
  html_url: i.url,
  labels: i.labels.nodes.map((l) => ({ name: l.name })),
  state_reason:
    i.state.type === "canceled" ? "not_planned" : i.state.type === "duplicate" ? "duplicate" : null,
  assignees: i.assignee ? [{ login: i.assignee.displayName }] : [],
});

const toComment = (c: LnComment): Comment => ({
  id: c.id,
  body: hideMarker(c.body),
  created_at: c.createdAt,
  html_url: c.url,
  user: c.user ? { login: c.user.displayName } : null,
});

/** Anyone in the workspace who can see a ticket can edit it. Those writing through another service can't. */
const who = ({ user, botActor }: LnBy): { name: string; canWrite: boolean } => ({
  name: botActor?.name ?? user?.displayName ?? "someone outside Linear",
  canWrite: user !== null && !botActor && user.active && !user.app,
});

const act = (at: string, by: LnBy): Act => {
  const { name, canWrite } = who(by);
  return { at, by: name, canWrite };
};

/**
 * A Linear team as Ash's tracker. Tickets are the team's issues, numbered as
 * Linear numbers them, so `ASH-12` is ticket 12. Code lives on a GitHub or
 * GitLab forge, paired with the team.
 */
export class LinearTracker implements Tracker {
  readonly kind = "linear";
  readonly name: string;
  private teamId: string | undefined;
  private labelIds: Map<string, string> | undefined;

  constructor(
    private readonly ln: Linear,
    /** The team's key, such as `ASH`. */
    readonly team: string,
    private readonly log: (line: string) => void = () => undefined,
    private readonly sharing?: Sharing,
  ) {
    this.team = team.toUpperCase();
    this.name = `linear:${this.team}`;
  }

  ticketName(n: number): string {
    return `${this.team}-${String(n)}`;
  }

  branchKey(n: number): string {
    return this.ticketName(n).toLowerCase();
  }

  closingLine(n: number): string {
    return `Closes ${this.ticketName(n)}`;
  }

  private raw(n: number): Promise<LnIssue> {
    return this.named(this.ticketName(n));
  }

  private async named(id: string): Promise<LnIssue> {
    const data = await this.ln.query<{ issue: LnIssue | null }>(
      `query($id: String!) { issue(id: $id) { ${ISSUE_FIELDS} } }`,
      { id },
    );
    if (!data.issue) throw new LinearError(404, `${id} was not found in Linear`);
    return data.issue;
  }

  async getIssue(n: number): Promise<Issue> {
    return toIssue(await this.raw(n));
  }

  async listComments(n: number): Promise<Comment[]> {
    const data = await this.ln.query<{ issue: { comments: { nodes: LnComment[] } } | null }>(
      `query($id: String!) { issue(id: $id) { comments(first: 250) { nodes { ${COMMENT_FIELDS} } } } }`,
      { id: this.ticketName(n) },
    );
    const nodes = await onlyWriters(
      data.issue?.comments.nodes ?? [],
      who,
      this.ticketName(n),
      this.log,
    );
    return nodes.map(toComment).sort((a, b) => a.created_at.localeCompare(b.created_at));
  }

  async history(n: number): Promise<TicketHistory> {
    const entries: LnHistory[] = [];
    let created: { createdAt: string; creator: LnUser | null; botActor: LnBy["botActor"] };
    let after: string | null = null;
    for (;;) {
      const data: {
        issue:
          | (typeof created & {
              history: {
                nodes: LnHistory[];
                pageInfo: { hasNextPage: boolean; endCursor: string | null };
              };
            })
          | null;
      } = await this.ln.query(HISTORY_QUERY, { id: this.ticketName(n), after });
      if (!data.issue) throw new LinearError(404, `${this.ticketName(n)} was not found in Linear`);
      created = data.issue;
      entries.push(...data.issue.history.nodes);
      if (!data.issue.history.pageInfo.hasNextPage) break;
      after = data.issue.history.pageInfo.endCursor;
    }
    entries.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    const atCreation = act(created.createdAt, {
      user: created.creator,
      botActor: created.botActor,
    });
    const by = (h: LnHistory): LnBy => ({ user: h.actor, botActor: h.botActor });
    // Linear groups edits made close together, so an edit counts from the entry's last change.
    const lastChange = (h: LnHistory | undefined): Act =>
      h ? act(h.updatedAt, by(h)) : atCreation;
    const released = entries
      .filter((h) => h.addedLabels?.some((l) => l.name === LABELS.go))
      .map((h) => act(h.createdAt, by(h)));
    return {
      // Labels a ticket was created with have no entry of their own.
      released: released.length ? released : [atCreation],
      written: [
        lastChange(entries.filter((h) => h.toTitle !== null).at(-1)),
        lastChange(entries.filter((h) => h.updatedDescription).at(-1)),
      ],
    };
  }

  async addComment(n: number, body: string): Promise<Comment> {
    const issue = await this.raw(n);
    const data = await this.ln.query<{ commentCreate: { comment: LnComment } }>(
      `mutation($input: CommentCreateInput!) { commentCreate(input: $input) { comment { ${COMMENT_FIELDS} } } }`,
      { input: { issueId: issue.id, body: showMarker(body) } },
    );
    return toComment(data.commentCreate.comment);
  }

  private async team_(): Promise<string> {
    if (this.teamId) return this.teamId;
    const data = await this.ln.query<{ teams: { nodes: { id: string }[] } }>(
      `query($key: String!) { teams(filter: { key: { eq: $key } }) { nodes { id } } }`,
      { key: this.team },
    );
    const id = data.teams.nodes[0]?.id;
    if (!id) throw new LinearError(404, `No Linear team with the key ${this.team}`);
    this.teamId = id;
    return id;
  }

  /** Ash's labels the team can use, its own or the workspace's, by name. */
  private async labels(): Promise<Map<string, string>> {
    if (this.labelIds) return this.labelIds;
    const teamId = await this.team_();
    const names = LABEL_DEFINITIONS.map((l) => l.name);
    const data = await this.ln.query<{
      issueLabels: { nodes: { id: string; name: string; team: { id: string } | null }[] };
    }>(
      `query($names: [String!]) { issueLabels(first: 250, filter: { name: { in: $names } }) { nodes { id name team { id } } } }`,
      { names },
    );
    const map = new Map<string, string>();
    for (const l of data.issueLabels.nodes) {
      if (!l.team || l.team.id === teamId) map.set(l.name, l.id);
    }
    this.labelIds = map;
    return map;
  }

  async ensureLabels(): Promise<void> {
    const map = await this.labels();
    const teamId = await this.team_();
    for (const label of LABEL_DEFINITIONS) {
      if (map.has(label.name)) continue;
      const data = await this.ln.query<{ issueLabelCreate: { issueLabel: { id: string } } }>(
        `mutation($input: IssueLabelCreateInput!) { issueLabelCreate(input: $input) { issueLabel { id } } }`,
        {
          input: {
            name: label.name,
            color: `#${label.color}`,
            description: label.description,
            teamId,
          },
        },
      );
      map.set(label.name, data.issueLabelCreate.issueLabel.id);
    }
  }

  async setLabels(n: number, change: LabelChange): Promise<void> {
    if (!change.add?.length && !change.remove?.length) return;
    const issue = await this.raw(n);
    if (change.add?.some((name) => !this.labelIds?.has(name))) await this.ensureLabels();
    const ids = await this.labels();
    const remove = new Set(change.remove ?? []);
    const keep = issue.labels.nodes.filter((l) => !remove.has(l.name)).map((l) => l.id);
    const add = (change.add ?? []).map((name) => ids.get(name)).filter((id) => id !== undefined);
    const labelIds = [...new Set([...keep, ...add])];
    const before = issue.labels.nodes.map((l) => l.id);
    if (labelIds.length === before.length && labelIds.every((id) => before.includes(id))) return;
    await this.update(issue.id, { labelIds });
  }

  async status(n: number): Promise<TicketStatus> {
    const name = this.ticketName(n);
    const { issue } = await this.ln.query<{
      issue: { id: string; state: LnState; team: { states: { nodes: LnState[] } } } | null;
    }>(
      `query($id: String!) { issue(id: $id) { id state { id name type position } team { states(first: 250) { nodes { id name type position } } } } }`,
      { id: name },
    );
    if (!issue) throw new LinearError(404, `${name} was not found in Linear`);
    return {
      now: toStatus(issue.state),
      choices: issue.team.states.nodes.sort((a, b) => a.position - b.position).map(toStatus),
      move: (to) => this.update(issue.id, { stateId: to.id }),
    };
  }

  private async update(id: string, input: Record<string, unknown>): Promise<void> {
    await this.ln.query(
      `mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }`,
      { id, input },
    );
  }

  async issuesWithLabel(label: string, state: "open" | "closed" = "open"): Promise<Issue[]> {
    const issues = await this.find({
      labels: { name: { eq: label } },
      state: { type: state === "open" ? { nin: DONE } : { in: DONE } },
    });
    return issues.filter((i) => isOurs(i, this.sharing));
  }

  openIssues(): Promise<Issue[]> {
    return this.find({ state: { type: { nin: DONE } } });
  }

  async allIssues(since?: Date): Promise<Issue[]> {
    const issues = await this.find(since ? { updatedAt: { gt: since.toISOString() } } : {});
    return issues.filter((i) => isOurs(i, this.sharing));
  }

  async assign(n: number, who: string): Promise<string> {
    type Person = { id: string; displayName: string };
    const user =
      who === "me"
        ? (await this.ln.query<{ viewer: Person }>("query { viewer { id displayName } }")).viewer
        : (
            await this.ln.query<{ users: { nodes: Person[] } }>(
              `query($who: String!) { users(first: 1, filter: { or: [{ displayName: { eqIgnoreCase: $who } }, { email: { eqIgnoreCase: $who } }] }) { nodes { id displayName } } }`,
              { who },
            )
          ).users.nodes[0];
    if (!user)
      throw new LinearError(404, `Linear has nobody with the display name or email ${who}`);
    await this.update((await this.raw(n)).id, { assigneeId: user.id });
    return user.displayName;
  }

  private async find(filter: Record<string, unknown>): Promise<Issue[]> {
    const all: Issue[] = [];
    let after: string | null = null;
    for (;;) {
      const data: {
        issues: { nodes: LnIssue[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
      } = await this.ln.query(
        `query($filter: IssueFilter, $after: String) { issues(first: 100, after: $after, filter: $filter) { nodes { ${ISSUE_FIELDS} } pageInfo { hasNextPage endCursor } } }`,
        { after, filter: { team: { key: { eq: this.team } }, ...filter } },
      );
      all.push(...data.issues.nodes.map(toIssue));
      if (!data.issues.pageInfo.hasNextPage) return all;
      after = data.issues.pageInfo.endCursor;
    }
  }

  async createIssue(issue: NewIssue): Promise<Issue> {
    const labelIds: string[] = [];
    for (const name of issue.labels) labelIds.push(await this.labelId(name));
    const data = await this.ln.query<{ issueCreate: { issue: LnIssue } }>(
      `mutation($input: IssueCreateInput!) { issueCreate(input: $input) { issue { ${ISSUE_FIELDS} } } }`,
      {
        input: {
          teamId: await this.team_(),
          title: issue.title,
          description: issue.body,
          labelIds,
        },
      },
    );
    return toIssue(data.issueCreate.issue);
  }

  /** Finds a label the team can use, or creates it. */
  private async labelId(name: string): Promise<string> {
    const teamId = await this.team_();
    const data = await this.ln.query<{
      issueLabels: { nodes: { id: string; team: { id: string } | null }[] };
    }>(
      `query($name: String!) { issueLabels(first: 50, filter: { name: { eqIgnoreCase: $name } }) { nodes { id team { id } } } }`,
      { name },
    );
    const known = data.issueLabels.nodes.find((l) => !l.team || l.team.id === teamId);
    if (known) return known.id;
    const made = await this.ln.query<{ issueLabelCreate: { issueLabel: { id: string } } }>(
      `mutation($input: IssueLabelCreateInput!) { issueLabelCreate(input: $input) { issueLabel { id } } }`,
      { input: { name, teamId } },
    );
    return made.issueLabelCreate.issueLabel.id;
  }

  /** Linear's own name for a ticket, or undefined if it is in another tracker. */
  private identifier(t: TicketId): string | undefined {
    const team = /^linear:(.+)$/i.exec(t.tracker)?.[1];
    return team && `${team.toUpperCase()}-${String(t.number)}`;
  }

  async addBlocker(n: number, blocker: TicketId): Promise<boolean> {
    const name = this.identifier(blocker);
    if (!name) return false;
    const [first, then] = [await this.named(name), await this.raw(n)];
    await this.ln.query(
      `mutation($input: IssueRelationCreateInput!) { issueRelationCreate(input: $input) { success } }`,
      { input: { issueId: first.id, relatedIssueId: then.id, type: "blocks" } },
    );
    return true;
  }

  async addToEpic(epic: number, ticket: TicketId): Promise<boolean> {
    const name = this.identifier(ticket);
    if (!name) return false;
    const [child, parent] = [await this.named(name), await this.raw(epic)];
    await this.update(child.id, { parentId: parent.id });
    return true;
  }

  async parentIssue(n: number): Promise<Issue | undefined> {
    const data = await this.ln.query<{ issue: { parent: LnIssue | null } | null }>(
      `query($id: String!) { issue(id: $id) { parent { ${ISSUE_FIELDS} } } }`,
      { id: this.ticketName(n) },
    );
    const parent = data.issue?.parent;
    return parent ? this.place(parent) : undefined;
  }

  async subIssues(n: number): Promise<Issue[]> {
    const data = await this.ln.query<{ issue: { children: { nodes: LnIssue[] } } | null }>(
      `query($id: String!) { issue(id: $id) { children(first: 250) { nodes { ${ISSUE_FIELDS} } } } }`,
      { id: this.ticketName(n) },
    );
    return (data.issue?.children.nodes ?? []).map((i) => this.place(i));
  }

  /** Issues with a "blocks" relation to this one, in any team the key can see. */
  async blockedBy(n: number): Promise<Issue[]> {
    const data = await this.ln.query<{
      issue: { inverseRelations: { nodes: { type: string; issue: LnIssue }[] } } | null;
    }>(
      `query($id: String!) { issue(id: $id) { inverseRelations(first: 250) { nodes { type issue { ${ISSUE_FIELDS} } } } } }`,
      { id: this.ticketName(n) },
    );
    return (data.issue?.inverseRelations.nodes ?? [])
      .filter((r) => r.type === "blocks")
      .map((r) => this.place(r.issue));
  }

  linksNote(): Promise<string> {
    return Promise.resolve("Linear's own blocks relations and sub-issues, across teams too");
  }

  whyNotOurs(issue: Issue): string | undefined {
    return whyNotOurs(issue, this.sharing, this.name);
  }

  async setBody(n: number, body: string): Promise<void> {
    const issue = await this.raw(n);
    await this.update(issue.id, { description: body });
  }

  /** Says which team a linked issue is in, when it isn't this one. */
  private place(i: LnIssue): Issue {
    const team = i.identifier.replace(/-\d+$/, "").toUpperCase();
    return team === this.team ? toIssue(i) : { ...toIssue(i), tracker: `linear:${team}` };
  }
}
