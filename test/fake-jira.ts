import type { Node } from "../src/jira/adf.js";

export interface FakeIssue {
  id: string;
  key: string;
  fields: Record<string, unknown> & { labels: string[]; description: Node | null };
  comments: object[];
  changes: object[];
}

export const person = (id: string, over: object = {}) => ({
  accountId: id,
  displayName: id.toUpperCase(),
  accountType: "atlassian",
  active: true,
  ...over,
});

/** As much of Jira Cloud's REST API as Ash uses, in memory. Ash signs in as `me`. */
export class FakeJira {
  readonly issues = new Map<string, FakeIssue>();
  readonly calls: { method: string; path: string; query: URLSearchParams; body: unknown }[] = [];
  /** Who can edit the project's tickets, besides Ash. */
  editors = ["dev"];
  missing: string[] = [];
  linkTypes = [{ name: "Blocks", inward: "is blocked by", outward: "blocks" }];
  /** Answers instead of Jira, for one call. */
  next: (() => Response) | undefined;
  pageSize = 100;
  /** Where every ticket can go, by the move's id. */
  transitions: { id: string; to: { name: string; statusCategory: { key: string } } }[] = [];

  add(key: string, fields: object = {}): FakeIssue {
    const issue: FakeIssue = {
      id: String(10_000 + this.issues.size),
      key,
      fields: {
        summary: `Ticket ${key}`,
        description: null,
        status: { name: "To Do", statusCategory: { key: "new" } },
        labels: [],
        created: "2026-12-01T10:00:00.000+0100",
        creator: person("dev"),
        ...fields,
      },
      comments: [],
      changes: [],
    };
    this.issues.set(key, issue);
    return issue;
  }

  readonly fetch = ((url: string, init: RequestInit) => {
    const { pathname, searchParams: query } = new URL(url);
    const path = pathname.replace("/rest/api/3", "");
    const body = init.body ? (JSON.parse(init.body as string) as unknown) : undefined;
    const method = init.method ?? "GET";
    this.calls.push({ method, path, query, body });
    const next = this.next;
    this.next = undefined;
    if (next) return Promise.resolve(next());
    const answer = this.answer(method, path, query, body);
    return Promise.resolve(
      answer === undefined
        ? Response.json({ errorMessages: ["Issue does not exist"], errors: {} }, { status: 404 })
        : Response.json(answer),
    );
  }) as unknown as typeof fetch;

  private page(all: readonly object[], key: string, query: URLSearchParams): object {
    const startAt = Number(query.get("startAt"));
    return { total: all.length, [key]: all.slice(startAt, startAt + this.pageSize) };
  }

  private answer(method: string, path: string, query: URLSearchParams, body: unknown): unknown {
    const [, name = "", what] = /^\/issue\/([A-Z]+-\d+)(?:\/(\w+))?$/.exec(path) ?? [];
    const issue = this.issues.get(name);
    if (path === "/myself") return person("me");
    if (path === "/mypermissions") {
      const permissions = (query.get("permissions") ?? "")
        .split(",")
        .map((p) => [p, { havePermission: p !== "ADMINISTER" && !this.missing.includes(p) }]);
      return { permissions: Object.fromEntries(permissions) as object };
    }
    if (path === "/user/permission/search")
      return this.editors.filter((e) => e === query.get("accountId")).map((e) => person(e));
    if (path === "/user/assignable/search") return [person("ada"), person("adam")];
    if (path === "/issueLinkType") return { issueLinkTypes: this.linkTypes };
    if (path === "/issueLink") return null;
    if (path.startsWith("/issue/createmeta/"))
      return this.page(
        [
          { id: "1", name: "Sub-task", hierarchyLevel: -1, subtask: true },
          { id: "2", name: "Bug", hierarchyLevel: 0 },
          { id: "3", name: "Task", hierarchyLevel: 0 },
          { id: "4", name: "Epic", hierarchyLevel: 1 },
        ],
        "issueTypes",
        query,
      );
    if (path === "/search/jql") {
      const at = Number(query.get("nextPageToken") ?? 0);
      const all = [...this.issues.values()];
      const end = at + this.pageSize;
      return {
        issues: all.slice(at, end),
        ...(end < all.length ? { nextPageToken: String(end) } : {}),
      };
    }
    if (path === "/issue" && method === "POST") {
      const { fields } = body as { fields: object };
      const { id, key } = this.add(`ASH-${String(this.issues.size + 1)}`, fields);
      return { id, key };
    }
    if (!issue) return undefined;
    if (what === "assignee") return null;
    if (what === "transitions") {
      if (method === "GET") return { transitions: this.transitions };
      const { id } = (body as { transition: { id: string } }).transition;
      issue.fields.status = this.transitions.find((t) => t.id === id)?.to;
      return null;
    }
    if (what === "changelog") return this.page(issue.changes, "values", query);
    if (what === "comment") {
      if (method === "GET") return this.page(issue.comments, "comments", query);
      const made = {
        id: String(issue.comments.length + 1),
        author: person("me"),
        created: new Date().toISOString(),
        body: (body as { body: Node }).body,
      };
      issue.comments.push(made);
      return made;
    }
    if (method === "PUT") {
      const { fields = {}, update } = body as {
        fields?: object;
        update?: { labels: { add?: string; remove?: string }[] };
      };
      Object.assign(issue.fields, fields);
      for (const { add, remove } of update?.labels ?? []) {
        issue.fields.labels = issue.fields.labels.filter((l) => l !== remove && l !== add);
        if (add) issue.fields.labels.push(add);
      }
    }
    return issue;
  }
}
