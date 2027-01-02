import type { CiJob } from "../hosts/ci.js";
import { onlyWriters, WriteAccess } from "../hosts/trust.js";
import type {
  Comment,
  Conversation,
  Forge,
  NewPull,
  PullRequest,
  ReviewComment,
} from "../hosts/types.js";
import { createOnce, HostError, sameComment } from "../util/retry.js";
import { branchBuilds, checkPipelines, commitBuilds } from "./ci.js";
import { fromBitbucket, toBitbucket } from "./markdown.js";

export class BitbucketError extends HostError {
  override name = "BitbucketError";
  constructor(
    status: number,
    readonly method: string,
    readonly path: string,
    detail: string,
  ) {
    super(status, `Bitbucket ${method} ${path} failed with ${String(status)}: ${detail}`);
  }
}

/** Where Bitbucket Cloud serves git and its pages. */
export const BITBUCKET_URL = "https://bitbucket.org";
/** The user name that git gives Bitbucket with an API token. */
export const GIT_USER = "x-bitbucket-api-token-auth";

interface Page<T> {
  values: T[];
  next?: string;
}

/** A small client for Bitbucket Cloud's REST API, signed in with an API token that has scopes. */
export class Bitbucket {
  constructor(
    private readonly token: string,
    private readonly fetchFn: typeof fetch = fetch,
    private readonly apiUrl = "https://api.bitbucket.org/2.0",
  ) {}

  /** Sends a request, with a form or anything else as JSON, and returns the answer as text. */
  async text(method: string, path: string, body?: unknown): Promise<string> {
    const form = body instanceof URLSearchParams;
    const res = await this.fetchFn(`${this.apiUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        "user-agent": "ash",
        ...(body === undefined
          ? {}
          : { "content-type": form ? "application/x-www-form-urlencoded" : "application/json" }),
      },
      ...(body === undefined ? {} : { body: form ? body.toString() : JSON.stringify(body) }),
    });
    const text = await res.text();
    if (!res.ok) throw new BitbucketError(res.status, method, path, text.slice(0, 500));
    return text;
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const text = await this.text(method, path, body);
    return (text ? JSON.parse(text) : undefined) as T;
  }

  get<T>(path: string): Promise<T> {
    return this.request<T>("GET", path);
  }

  /** Reads every page of a list, 50 at a time, which is the most some lists allow. */
  async list<T>(path: string): Promise<T[]> {
    const all: T[] = [];
    let next: string | undefined = `${path}${path.includes("?") ? "&" : "?"}pagelen=50`;
    while (next !== undefined) {
      const page: Page<T> = await this.get<Page<T>>(next);
      all.push(...page.values);
      // The token only ever goes to the API.
      next = page.next?.startsWith(`${this.apiUrl}/`)
        ? page.next.slice(this.apiUrl.length)
        : undefined;
    }
    return all;
  }
}

interface BbUser {
  uuid: string;
  display_name?: string;
  nickname?: string;
  /** `app_user` is an app, or an access token that belongs to no person. */
  type?: string;
}

interface BbSide {
  branch: { name: string } | null;
  commit: { hash: string } | null;
  /** Null once a fork is deleted. */
  repository: { uuid: string } | null;
}

interface BbPull {
  id: number;
  title: string;
  description: string | null;
  state: string;
  draft?: boolean;
  created_on: string;
  updated_on: string;
  closed_on?: string | null;
  source: BbSide;
  destination: BbSide;
  reviewers?: { uuid: string }[];
  links: { html: { href: string } };
}

interface BbComment {
  id: number;
  created_on: string;
  content: { raw: string | null };
  user: BbUser | null;
  deleted?: boolean;
  /** Part of a review that its author hasn't finished. */
  pending?: boolean;
  inline?: { path: string; to?: number | null; from?: number | null };
  links: { html: { href: string } };
}

/**
 * Fields that Bitbucket leaves out unless they are asked for. Asking for a
 * commit's parents also makes it give the commit's whole id, not 12 characters.
 */
const extra = (under = ""): string =>
  `fields=${["closed_on", "source.commit.parents.hash", "destination.commit.parents.hash"]
    .map((f) => encodeURIComponent(`+${under}${f}`))
    .join(",")}`;

const nameOf = (u: BbUser | null): string =>
  u
    ? `${u.nickname ?? u.display_name ?? u.uuid}${u.type === "app_user" ? "[bot]" : ""}`
    : "a deleted account";

export function toPull(p: BbPull): PullRequest {
  const closed = p.state === "OPEN" ? null : (p.closed_on ?? p.updated_on);
  return {
    number: p.id,
    html_url: p.links.html.href,
    title: p.title,
    body: fromBitbucket(p.description ?? ""),
    draft: p.draft ?? false,
    created_at: p.created_on,
    head: { ref: p.source.branch?.name ?? "", sha: p.source.commit?.hash ?? "" },
    base: { ref: p.destination.branch?.name ?? "", sha: p.destination.commit?.hash ?? "" },
    mergeable: null,
    closed_at: closed,
    merged_at: p.state === "MERGED" ? closed : null,
    fork: p.source.repository?.uuid !== p.destination.repository?.uuid,
  };
}

const toComment = (c: BbComment): Comment => ({
  id: c.id,
  body: fromBitbucket(c.content.raw ?? ""),
  created_at: c.created_on,
  html_url: c.links.html.href,
  user: c.user ? { login: nameOf(c.user) } : null,
});

/** Splits a pull request's comments into general ones and those on files and lines. */
export function toConversation(all: readonly BbComment[]): Conversation {
  const comments: Comment[] = [];
  const lineComments: ReviewComment[] = [];
  for (const c of all) {
    const { inline } = c;
    if (inline) {
      lineComments.push({
        ...toComment(c),
        body: fromBitbucket(c.content.raw ?? ""),
        path: inline.path,
        line: inline.to ?? null,
        original_line: inline.from ?? null,
      });
    } else {
      comments.push(toComment(c));
    }
  }
  // Approving or asking for changes has no text on Bitbucket.
  return { comments, reviews: [], lineComments };
}

/**
 * A Bitbucket Cloud repository. It holds code only: Bitbucket's own issues
 * ended in August 2026, so tickets live in Jira or Linear.
 */
export class BitbucketHost implements Forge {
  readonly kind = "bitbucket";
  readonly cloneUrl: string;
  private readonly repo: string;
  private readonly writers: WriteAccess;
  /** Whether each pull request last had conflicts, and between which commits. */
  private readonly conflicts = new Map<number, { between: string; found: boolean }>();

  constructor(
    private readonly bb: Bitbucket,
    /** `workspace/name`. */
    readonly path: string,
    private readonly log: (line: string) => void = () => undefined,
  ) {
    this.cloneUrl = `${BITBUCKET_URL}/${path}.git`;
    this.repo = `/repositories/${path}`;
    this.writers = new WriteAccess(async (uuid) => (await this.people()).has(uuid));
  }

  /** Everyone who can push, whether by themselves or through a group. */
  private async people(): Promise<Set<string>> {
    const [workspace = "", name = ""] = this.path.split("/");
    try {
      const all = await this.bb.list<{ permission: string; user: BbUser }>(
        `/workspaces/${workspace}/permissions/repositories/${name}`,
      );
      return new Set(all.filter((p) => p.permission !== "read").map((p) => p.user.uuid));
    } catch (err) {
      if (!(err instanceof BitbucketError && err.status === 403)) throw err;
      throw new Error(
        `Bitbucket won't say who can write to ${this.path}, so Ash can't tell whose comments to act on. Give Ash's account the admin permission on the repository, and its token the read:repository:bitbucket scope`,
        { cause: err },
      );
    }
  }

  /** An access token that belongs to no person isn't on the list of people, so Ash looks for itself. */
  private async mayWrite(user: BbUser): Promise<boolean> {
    if (user.type !== "app_user") return this.writers.has(user.uuid);
    return (await this.bb.get<BbUser>("/user")).uuid === user.uuid;
  }

  async checkAccess(): Promise<void> {
    await this.people();
  }

  private async pulls(query: string): Promise<PullRequest[]> {
    const page = `${this.repo}/pullrequests?${query}&${extra("values.")}`;
    return (await this.bb.list<BbPull>(page)).map(toPull).filter((p) => !p.fork);
  }

  openPulls(): Promise<PullRequest[]> {
    return this.pulls("state=OPEN");
  }

  async closedPulls(): Promise<PullRequest[]> {
    const states = "state=MERGED&state=DECLINED&state=SUPERSEDED";
    const { values } = await this.bb.get<Page<BbPull>>(
      `${this.repo}/pullrequests?${states}&sort=-updated_on&pagelen=50&${extra("values.")}`,
    );
    return values.map(toPull).filter((p) => !p.fork);
  }

  private pullPath(n: number): string {
    return `${this.repo}/pullrequests/${String(n)}`;
  }

  async getPull(n: number): Promise<PullRequest> {
    const pull = toPull(await this.bb.get<BbPull>(`${this.pullPath(n)}?${extra()}`));
    pull.head.sha = await this.wholeId(pull.head.sha);
    pull.base.sha = await this.wholeId(pull.base.sha);
    return pull.closed_at ? pull : { ...pull, mergeable: await this.mergeable(pull) };
  }

  private async wholeId(sha: string): Promise<string> {
    if (!sha || sha.length >= 40) return sha;
    try {
      return (await this.bb.get<{ hash: string }>(`${this.repo}/commit/${sha}`)).hash;
    } catch (err) {
      // The branch is deleted and its commits are cleared away: Bitbucket still gives the short id.
      if (err instanceof BitbucketError && err.status === 404) return sha;
      throw err;
    }
  }

  /** Asked only when either branch has moved, because Bitbucket limits requests by the hour. */
  private async mergeable(pull: PullRequest): Promise<boolean | null> {
    const between = `${pull.head.sha}..${pull.base.sha}`;
    const known = this.conflicts.get(pull.number);
    if (known?.between === between) return !known.found;
    try {
      const { values } = await this.bb.get<Page<unknown>>(
        `${this.pullPath(pull.number)}/conflicts`,
      );
      this.conflicts.set(pull.number, { between, found: values.length > 0 });
      return values.length === 0;
    } catch (err) {
      // One of the branches is gone.
      if (err instanceof BitbucketError && err.status === 404) return null;
      throw err;
    }
  }

  private async commentsOn(n: number): Promise<BbComment[]> {
    const all = await this.bb.list<BbComment>(`${this.pullPath(n)}/comments`);
    return all.filter((c) => !c.deleted && !c.pending);
  }

  async conversation(n: number): Promise<Conversation> {
    const heard = await onlyWriters(
      await this.commentsOn(n),
      ({ user }) => ({ name: nameOf(user), canWrite: user ? this.mayWrite(user) : false }),
      `bitbucket:${this.path}#${String(n)}`,
      this.log,
    );
    return toConversation(heard);
  }

  createPull(pull: NewPull): Promise<PullRequest> {
    return createOnce(
      async () =>
        toPull(
          await this.bb.request<BbPull>("POST", `${this.repo}/pullrequests?${extra()}`, {
            title: pull.title,
            description: toBitbucket(pull.body),
            source: { branch: { name: pull.head } },
            destination: { branch: { name: pull.base } },
            draft: pull.draft,
            close_source_branch: true,
          }),
        ),
      async () => (await this.openPulls()).find((p) => p.head.ref === pull.head),
    );
  }

  async setPullBody(n: number, body: string): Promise<void> {
    const { title, draft, reviewers = [] } = await this.bb.get<BbPull>(this.pullPath(n));
    await this.bb.request("PUT", this.pullPath(n), {
      description: toBitbucket(body),
      // What an update leaves out, Bitbucket can take off.
      title,
      draft: draft ?? false,
      reviewers: reviewers.map(({ uuid }) => ({ uuid })),
    });
  }

  async commentOnPull(n: number, body: string): Promise<Comment> {
    const raw = toBitbucket(body);
    const from = Date.now();
    return createOnce(
      async () =>
        toComment(
          await this.bb.request<BbComment>("POST", `${this.pullPath(n)}/comments`, {
            content: { raw },
          }),
        ),
      async () => sameComment((await this.commentsOn(n)).map(toComment), fromBitbucket(raw), from),
    );
  }

  /** Bitbucket's pull requests have no labels. What Ash would say with one is in the description too. */
  labelPull(): Promise<void> {
    return Promise.resolve();
  }

  pullCi(pull: PullRequest): Promise<CiJob[]> {
    return commitBuilds(this.bb, this.repo, pull.head.sha);
  }

  branchCi(branch: string): Promise<CiJob[]> {
    return branchBuilds(this.bb, this.repo, branch);
  }

  async checkCi(branch: string): Promise<void> {
    await this.branchCi(branch);
    await checkPipelines(this.bb, this.repo);
  }

  async readFile(path: string): Promise<string | undefined> {
    try {
      return await this.bb.text("GET", `${this.repo}/src/HEAD/${encodeURI(path)}`);
    } catch (err) {
      if (err instanceof BitbucketError && err.status === 404) return undefined;
      throw err;
    }
  }

  fileUrl(sha: string, path: string): string {
    return `${BITBUCKET_URL}/${this.path}/raw/${sha}/${path}`;
  }
}
