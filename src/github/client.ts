import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { HostError } from "../util/retry.js";

export class GitHubError extends HostError {
  override name = "GitHubError";
  constructor(
    status: number,
    readonly method: string,
    readonly path: string,
    detail: string,
  ) {
    super(status, `GitHub ${method} ${path} failed with ${String(status)}: ${detail}`);
  }
}

/** A small GitHub REST client. Only the calls Ash needs. The fetch it is given decides about retries. */
export class GitHub {
  constructor(
    /** A token, or a function that returns the current one, such as a GitHub App's. */
    private readonly token: string | (() => Promise<string>),
    private readonly baseUrl = "https://api.github.com",
    private readonly fetchFn: typeof fetch = (...args) => fetch(...args),
  ) {}

  /** Reads something that isn't JSON, such as a log. */
  async text(path: string): Promise<string> {
    return (await this.send("GET", path)).text();
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const text = await (await this.send(method, path, body)).text();
    return (text ? JSON.parse(text) : undefined) as T;
  }

  /** What a classic token may do, or undefined for other tokens, which don't say. */
  async scopes(): Promise<string[] | undefined> {
    const header = (await this.send("GET", "/rate_limit")).headers.get("x-oauth-scopes");
    return header?.split(",").map((s) => s.trim());
  }

  private async send(method: string, path: string, body?: unknown): Promise<Response> {
    const token = typeof this.token === "string" ? this.token : await this.token();
    const res = await this.fetchFn(`${this.baseUrl}${path}`, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
        "user-agent": "ash",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!res.ok) throw new GitHubError(res.status, method, path, (await res.text()).slice(0, 500));
    return res;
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

/** Finds a token: GITHUB_TOKEN, then GH_TOKEN, then the GitHub CLI's login. */
export async function resolveToken(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const fromEnv = env.GITHUB_TOKEN ?? env.GH_TOKEN;
  if (fromEnv) return fromEnv;
  try {
    const { stdout } = await promisify(execFile)("gh", ["auth", "token"]);
    const token = stdout.trim();
    if (token) return token;
  } catch {
    // fall through to the error below
  }
  throw new Error("No GitHub token: set GITHUB_TOKEN, or sign in with `gh auth login`.");
}

export interface RepoRef {
  readonly owner: string;
  readonly name: string;
}

export function parseRepo(text: string): RepoRef {
  const m = /^([\w.-]+)\/([\w.-]+)$/.exec(text);
  if (!m?.[1] || !m[2]) throw new Error(`expected owner/name, got "${text}"`);
  return { owner: m[1], name: m[2] };
}

/** Parses "owner/name#12" into a repository and issue number. */
export function parseIssueRef(text: string): { repo: RepoRef; number: number } {
  const m = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(text);
  if (!m?.[1] || !m[2]) throw new Error(`expected owner/name#number, got "${text}"`);
  return { repo: parseRepo(m[1]), number: Number(m[2]) };
}

export function repoPath(repo: RepoRef): string {
  return `/repos/${repo.owner}/${repo.name}`;
}
