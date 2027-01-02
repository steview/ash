import type { CiJob } from "../hosts/ci.js";
import { onlyWriters, once } from "../hosts/trust.js";
import {
  ticketKeyOf,
  type Comment,
  type Conversation,
  type Forge,
  type NewPull,
  type PullRequest,
  type ReviewComment,
} from "../hosts/types.js";
import { createOnce, sameComment } from "../util/retry.js";
import { AzureAccess } from "./access.js";
import { AZURE_URL } from "./address.js";
import { branchJobs, pullJobs, type BuildsOf } from "./ci.js";
import { AzureError, nameOf, type AzureDevOps, type AzureUser } from "./client.js";
import { joinDescription, MORE, splitDescription } from "./markdown.js";

/** The id of the permissions on Git repositories. */
export const GIT_PERMISSIONS = "2e9eb7ed-3c0a-47d4-87c1-0ffdd275fd87";

interface AzurePull {
  pullRequestId: number;
  title: string;
  description?: string | null;
  status: string;
  isDraft?: boolean;
  creationDate: string;
  closedDate?: string | null;
  sourceRefName: string;
  targetRefName: string;
  mergeStatus?: string;
  lastMergeSourceCommit?: { commitId: string } | null;
  lastMergeTargetCommit?: { commitId: string } | null;
  /** Set when it comes from a fork. */
  forkSource?: unknown;
}

interface AzureComment {
  id: number;
  author?: AzureUser | null;
  content?: string | null;
  publishedDate: string;
  /** `system` for what Azure DevOps says itself, such as that someone voted. */
  commentType?: string;
  isDeleted?: boolean;
}

interface Thread {
  id: number;
  comments?: AzureComment[];
  isDeleted?: boolean;
  /** Set when it is about a file. */
  threadContext?: {
    filePath?: string | null;
    rightFileStart?: { line: number } | null;
    leftFileStart?: { line: number } | null;
  } | null;
}

/** One comment, with the thread it is in. */
interface Said {
  thread: Thread;
  comment: AzureComment;
}

const branchOf = (ref: string): string => ref.replace(/^refs\/heads\//, "");

/** Only `conflicts` means that it has them. The others are still being worked out, or failed. */
const MERGEABLE: Readonly<Record<string, boolean>> = {
  conflicts: false,
  succeeded: true,
  rejectedByPolicy: true,
};

/** An Azure Repos repository. */
export class AzureRepos implements Forge {
  readonly kind = "azure";
  readonly cloneUrl: string;
  private readonly repo: string;
  private readonly access: AzureAccess;
  private readonly builds: BuildsOf;

  constructor(
    private readonly api: AzureDevOps,
    /** `organisation/project/repository`. */
    readonly path: string,
    private readonly opts: {
      /** Its tickets are work items of the same organisation, for pull requests to link to. */
      ticketsHere: boolean;
      log?: (line: string) => void;
    },
  ) {
    const [organisation = "", project = "", name = ""] = path.split("/");
    this.cloneUrl = `${AZURE_URL}/${organisation}/${project}/_git/${name}`;
    this.repo = `/${project}/_apis/git/repositories/${name}`;
    const ids = once(() => api.get<{ id: string; project: { id: string } }>(this.repo));
    this.builds = {
      api,
      repo: this.repo,
      project,
      web: `${AZURE_URL}/${organisation}/${project}`,
      id: async () => (await ids()).id,
    };
    const tokens = once(async () => {
      const { id, project: in_ } = await ids();
      return [`repoV2/${in_.id}/${id}`, `repoV2/${in_.id}`, "repoV2"];
    });
    this.access = new AzureAccess(api, {
      namespace: GIT_PERMISSIONS,
      name: "GenericContribute",
      label: "Contribute",
      where: `the repository ${decodeURIComponent(path)}`,
      tokens,
    });
  }

  async checkAccess(): Promise<void> {
    await this.access.check();
  }

  private page(n: number): string {
    return `${this.cloneUrl}/pullrequest/${String(n)}`;
  }

  private toPull(p: AzurePull): PullRequest {
    const open = p.status === "active";
    const closed = open ? null : (p.closedDate ?? p.creationDate);
    return {
      number: p.pullRequestId,
      html_url: this.page(p.pullRequestId),
      title: p.title,
      body: p.description ?? "",
      draft: p.isDraft ?? false,
      created_at: p.creationDate,
      head: { ref: branchOf(p.sourceRefName), sha: p.lastMergeSourceCommit?.commitId ?? "" },
      base: { ref: branchOf(p.targetRefName), sha: p.lastMergeTargetCommit?.commitId ?? "" },
      mergeable: open ? (MERGEABLE[p.mergeStatus ?? ""] ?? null) : null,
      closed_at: closed,
      merged_at: p.status === "completed" ? closed : null,
      fork: Boolean(p.forkSource),
    };
  }

  /** A list has only the first 400 characters of each description. */
  async openPulls(): Promise<PullRequest[]> {
    const all = await this.api.all<AzurePull>(
      `${this.repo}/pullrequests?searchCriteria.status=active`,
    );
    return all.map((p) => this.toPull(p)).filter((p) => !p.fork);
  }

  async closedPulls(): Promise<PullRequest[]> {
    const lists = await Promise.all(
      ["completed", "abandoned"].map((status) =>
        this.api.list<AzurePull>(
          `${this.repo}/pullrequests?searchCriteria.status=${status}&$top=100`,
        ),
      ),
    );
    return lists
      .flat()
      .map((p) => this.toPull(p))
      .filter((p) => !p.fork)
      .sort((a, b) => Date.parse(b.closed_at ?? "") - Date.parse(a.closed_at ?? ""))
      .slice(0, 100);
  }

  private pullPath(n: number): string {
    return `${this.repo}/pullrequests/${String(n)}`;
  }

  async getPull(n: number): Promise<PullRequest> {
    const pull = this.toPull(await this.api.get<AzurePull>(this.pullPath(n)));
    if (pull.body?.includes(MORE)) {
      const rest = await this.rest(n);
      pull.body = joinDescription(pull.body, rest?.comment.content ?? undefined);
    }
    // Azure DevOps looks at a push to the branch a little after it was made.
    if (!pull.closed_at && !pull.fork)
      pull.head.sha = (await this.tip(pull.head.ref)) ?? pull.head.sha;
    return pull;
  }

  private async tip(branch: string): Promise<string | undefined> {
    const refs = await this.api.list<{ name: string; objectId: string }>(
      `${this.repo}/refs?filter=${encodeURIComponent(`heads/${branch}`)}`,
    );
    return refs.find((r) => r.name === `refs/heads/${branch}`)?.objectId;
  }

  private async said(n: number): Promise<Said[]> {
    const threads = await this.api.list<Thread>(`${this.pullPath(n)}/threads`);
    return threads
      .filter((t) => !t.isDeleted)
      .flatMap((thread) => (thread.comments ?? []).map((comment) => ({ thread, comment })))
      .filter(({ comment: c }) => !c.isDeleted && c.commentType !== "system")
      .sort((a, b) => Date.parse(a.comment.publishedDate) - Date.parse(b.comment.publishedDate));
  }

  /** The comment of Ash's own that carries on a long description. */
  private async rest(n: number): Promise<Said | undefined> {
    const me = await this.api.me();
    return (await this.said(n)).find(
      ({ comment: c }) => c.author?.id === me.id && c.content?.startsWith(MORE),
    );
  }

  private toComment(n: number, { thread, comment: c }: Said): Comment {
    return {
      // Each thread numbers its own.
      id: `${String(thread.id)}.${String(c.id)}`,
      body: c.content ?? "",
      created_at: c.publishedDate,
      html_url: `${this.page(n)}?discussionId=${String(thread.id)}`,
      user: c.author ? { login: nameOf(c.author) } : null,
    };
  }

  async conversation(n: number): Promise<Conversation> {
    const heard = await onlyWriters(
      (await this.said(n)).filter(({ comment: c }) => !c.content?.startsWith(MORE)),
      ({ comment }) => this.access.who(comment.author),
      `azure:${this.path}!${String(n)}`,
      this.opts.log ?? (() => undefined),
    );
    const comments: Comment[] = [];
    const lineComments: ReviewComment[] = [];
    for (const x of heard) {
      const on = x.thread.threadContext;
      if (!on?.filePath) comments.push(this.toComment(n, x));
      else
        lineComments.push({
          ...this.toComment(n, x),
          body: x.comment.content ?? "",
          path: on.filePath.replace(/^\//, ""),
          line: on.rightFileStart?.line ?? null,
          original_line: on.leftFileStart?.line ?? null,
        });
    }
    // Approving or waiting for the author has no text in Azure DevOps.
    return { comments, reviews: [], lineComments };
  }

  async createPull(pull: NewPull): Promise<PullRequest> {
    const { description, rest } = splitDescription(pull.body);
    const key = this.opts.ticketsHere
      ? ticketKeyOf({ body: pull.body, head: { ref: pull.head, sha: "" } })
      : undefined;
    const made = await createOnce(
      async () =>
        this.toPull(
          await this.api.request<AzurePull>("POST", `${this.repo}/pullrequests`, {
            title: pull.title,
            description,
            sourceRefName: `refs/heads/${pull.head}`,
            targetRefName: `refs/heads/${pull.base}`,
            isDraft: pull.draft,
            completionOptions: {
              deleteSourceBranch: true,
              ...(key ? { transitionWorkItems: true } : {}),
            },
            ...(key && /^\d+$/.test(key) ? { workItemRefs: [{ id: key }] } : {}),
          }),
        ),
      async () => (await this.openPulls()).find((p) => p.head.ref === pull.head),
    );
    if (rest !== undefined) {
      try {
        await this.addThread(made.number, `${MORE}\n${rest}`);
      } catch (err) {
        // The pull request is open, and the next change to its description writes this again.
        this.opts.log?.(
          `Could not add the rest of the description: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return { ...made, body: pull.body };
  }

  async setPullBody(n: number, body: string): Promise<void> {
    const { description, rest } = splitDescription(body);
    const before = await this.rest(n);
    // First, so that the description never says there is more where there is none.
    if (rest !== undefined) {
      const content = `${MORE}\n${rest}`;
      if (before) await this.api.request("PATCH", this.commentPath(n, before), { content });
      else await this.addThread(n, content);
    }
    await this.api.request("PATCH", this.pullPath(n), { description });
    if (rest === undefined && before) await this.api.request("DELETE", this.commentPath(n, before));
  }

  private commentPath(n: number, { thread, comment }: Said): string {
    return `${this.pullPath(n)}/threads/${String(thread.id)}/comments/${String(comment.id)}`;
  }

  /** Starts a thread without a status, so that nobody has to resolve it before they merge. */
  private addThread(n: number, content: string): Promise<Comment> {
    const from = Date.now();
    return createOnce(
      async () => {
        const thread = await this.api.request<Thread>("POST", `${this.pullPath(n)}/threads`, {
          comments: [{ parentCommentId: 0, content, commentType: 1 }],
        });
        const [comment] = thread.comments ?? [];
        if (!comment) throw new Error("Azure DevOps didn't keep the comment");
        return this.toComment(n, { thread, comment });
      },
      async () =>
        sameComment(
          (await this.said(n)).map((x) => this.toComment(n, x)),
          content,
          from,
        ),
    );
  }

  commentOnPull(n: number, body: string): Promise<Comment> {
    return this.addThread(n, body);
  }

  async labelPull(n: number, labels: readonly string[]): Promise<void> {
    for (const name of labels)
      await this.api.request("POST", `${this.pullPath(n)}/labels`, { name });
  }

  pullCi(pull: PullRequest): Promise<CiJob[]> {
    return pullJobs(this.builds, pull);
  }

  async branchCi(branch: string): Promise<CiJob[]> {
    return branchJobs(this.builds, branch, await this.tip(branch));
  }

  async checkCi(branch: string): Promise<void> {
    await this.branchCi(branch);
  }

  async readFile(path: string): Promise<string | undefined> {
    const query = new URLSearchParams({
      path: `/${path}`,
      includeContent: "true",
      $format: "json",
    });
    try {
      const file = await this.api.get<{ content?: string }>(
        `${this.repo}/items?${query.toString()}`,
      );
      return file.content ?? "";
    } catch (err) {
      if (err instanceof AzureError && err.status === 404) return undefined;
      throw err;
    }
  }

  fileUrl(sha: string, path: string): string {
    const query = new URLSearchParams({
      path: `/${path}`,
      "versionDescriptor.versionType": "commit",
      "versionDescriptor.version": sha,
      $format: "octetStream",
      "api-version": "7.1",
    });
    const [organisation = ""] = this.path.split("/");
    return `${AZURE_URL}/${organisation}${this.repo}/items?${query.toString()}`;
  }
}
