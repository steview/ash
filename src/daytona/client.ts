/**
 * The parts of Daytona's API that Ash uses, over plain HTTPS. The names are
 * those of https://www.daytona.com/docs; only the fields Ash reads are here.
 */

import { createOnce, HostError, retryingFetch, type RetryOptions } from "../util/retry.js";

export const DAYTONA_KEY_ENV = "DAYTONA_API_KEY";
const API = "https://api.daytona.com";

/** What Ash's key must be allowed to do. Each also lets it read the same things. */
export const PERMISSIONS = [
  "write:sandboxes",
  "delete:sandboxes",
  "write:images",
  "write:secrets",
  "delete:secrets",
] as const;

/** How long a request may wait for something to happen before Ash asks again. */
const WAIT_MS = 30_000;

export interface Sandbox {
  id: string;
  status: string;
  toolbox_proxy_url?: string | null;
  labels?: Record<string, string> | null;
}

export interface SandboxSecrets {
  status?: string | null;
  error?: string | null;
}

export interface StoredSecret {
  name: string;
  updated_at: string;
}

export interface Process {
  id: string;
  state: string;
  exitCode?: number | null;
  reason?: string | null;
}

export interface LogPage {
  eof: boolean;
  nextCursor: string;
  truncatedHead: boolean;
  frames: { channel: string; data: string }[];
}

interface Answer<T> {
  body: T;
  headers: Headers;
}

/** One HTTPS address with its own sign-in: Daytona's API, or a sandbox's. */
class Api {
  private readonly send: typeof fetch;

  constructor(
    private readonly base: string,
    private readonly token: string,
    retry: RetryOptions,
  ) {
    // A part of a large folder goes up in one request, which a slow line needs time for.
    this.send = retryingFetch({ ...retry, requestMs: 5 * 60_000 });
  }

  async raw(method: string, path: string, init: RequestInit = {}): Promise<Response> {
    const headers = { ...(init.headers as object), authorization: `Bearer ${this.token}` };
    const res = await this.send(`${this.base}${path}`, { ...init, method, headers });
    if (res.ok) return res;
    const text = await res.text();
    let why = text.slice(0, 300);
    try {
      const { message } = JSON.parse(text) as { message?: unknown };
      if (typeof message === "string") why = message;
    } catch {
      // Not one of Daytona's own errors, so say what came.
    }
    const where = path.replace(/\?.*/, "");
    throw new HostError(
      res.status,
      `Daytona answered ${method} ${where} with ${String(res.status)}: ${why || "no reason given"}`,
    );
  }

  async json<T>(method: string, path: string, body?: unknown, headers = {}): Promise<Answer<T>> {
    const res = await this.raw(method, path, {
      headers: {
        ...headers,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { body: (text ? JSON.parse(text) : undefined) as T, headers: res.headers };
  }
}

const query = (values: Record<string, string | number | boolean>): string =>
  new URLSearchParams(
    Object.entries(values).map(([k, v]): [string, string] => [k, String(v)]),
  ).toString();

/** Whether an error says that what was asked about isn't there. */
export const isGone = (err: unknown): boolean => err instanceof HostError && err.status === 404;

/** Daytona's own API, for one project. */
export class Daytona {
  private readonly api: Api;

  constructor(
    key: string,
    private readonly retry: RetryOptions = {},
  ) {
    this.api = new Api(API, key, retry);
  }

  async permissions(): Promise<string[]> {
    const { body } = await this.api.json<{ project_permissions: string[] }>(
      "GET",
      "/api-keys/current",
    );
    return body.project_permissions;
  }

  /**
   * Makes a public container image ready to start sandboxes from, and returns
   * its id. Without a name, Daytona drops it a week after its last use.
   */
  async image(ref: string, log?: (line: string) => void): Promise<string> {
    const source = { type: "registry", ref };
    interface Image {
      id: string;
      status: string;
      error?: unknown;
    }
    let image = (await this.api.json<Image>("POST", "/images", { source })).body;
    for (let said = false; image.status !== "ready"; said = true) {
      if (image.status === "failed")
        throw new Error(`Daytona couldn't prepare ${ref}: ${JSON.stringify(image.error ?? "")}`);
      if (!said) log?.(`Daytona is preparing ${ref}`);
      const q = query({ wait: "ready", timeout_ms: WAIT_MS });
      image = (await this.api.json<Image>("GET", `/images/${image.id}?${q}`)).body;
    }
    return image.id;
  }

  /** Starts a sandbox. `idempotency_key` makes it safe to ask twice. */
  async create(request: { idempotency_key: string } & Record<string, unknown>): Promise<Sandbox> {
    const ask = async (): Promise<Sandbox> =>
      (await this.api.json<Sandbox>("POST", "/sandboxes", request)).body;
    // Asking again with the same key finds the first one.
    return createOnce(ask, () => Promise.resolve(undefined), this.retry);
  }

  async waitFor(id: string, status: string): Promise<Sandbox> {
    const q = query({ wait: status, timeout_ms: WAIT_MS });
    return (await this.api.json<Sandbox>("GET", `/sandboxes/${id}?${q}`)).body;
  }

  /** The sandboxes that have all of these labels and are not being deleted. */
  async search(labels: Record<string, string>): Promise<Sandbox[]> {
    const q = query({ labels: JSON.stringify(labels) });
    const { body } = await this.api.json<{ sandboxes: Sandbox[] }>("GET", `/sandboxes/search?${q}`);
    return body.sandboxes.filter((s) => !["deleting", "deleted", "failed"].includes(s.status));
  }

  /** Deletes a sandbox, unless it is gone already. */
  async delete(id: string): Promise<void> {
    await this.api.json("DELETE", `/sandboxes/${id}`).catch((err: unknown) => {
      if (!isGone(err)) throw err;
    });
  }

  async accessToken(id: string, seconds: number): Promise<string> {
    // A second token does no harm: each only ends by itself.
    const ask = async (): Promise<string> =>
      (
        await this.api.json<{ access_token: string }>("POST", `/sandboxes/${id}/access-token`, {
          ttl_seconds: seconds,
        })
      ).body.access_token;
    return createOnce(ask, () => Promise.resolve(undefined), this.retry);
  }

  /** The secrets whose names start with this. */
  async secrets(name_prefix: string): Promise<StoredSecret[]> {
    const all: StoredSecret[] = [];
    let cursor: string | null | undefined;
    do {
      const q = query({ name_prefix, limit: 200, ...(cursor ? { cursor } : {}) });
      const { body } = await this.api.json<{
        secrets: StoredSecret[];
        next_cursor?: string | null;
      }>("GET", `/secrets/search?${q}`);
      all.push(...body.secrets);
      cursor = body.next_cursor;
    } while (cursor);
    return all;
  }

  async setSecret(name: string, value: string, allowed_domains: readonly string[]): Promise<void> {
    await this.api.json("PUT", `/secrets/${name}`, { value, allowed_domains });
  }

  /** Deletes a secret, unless it is gone already. */
  async deleteSecret(name: string): Promise<void> {
    await this.api.json("DELETE", `/secrets/${name}`).catch((err: unknown) => {
      if (!isGone(err)) throw err;
    });
  }

  /** Gives a sandbox these secrets, each in an environment variable. */
  async attach(id: string, secrets: readonly { name: string; env: string }[]): Promise<void> {
    const now = await this.api.json<SandboxSecrets>("GET", `/sandboxes/${id}/secrets`);
    await this.api.json(
      "PUT",
      `/sandboxes/${id}/secrets`,
      { secrets },
      { "if-match": now.headers.get("etag") ?? "*" },
    );
  }

  async attached(id: string): Promise<SandboxSecrets> {
    return (await this.api.json<SandboxSecrets>("GET", `/sandboxes/${id}/secrets`)).body;
  }
}

/** Commands and files in one sandbox. */
export class Toolbox {
  private readonly api: Api;

  constructor(sandbox: Sandbox, token: string, retry: RetryOptions = {}) {
    const url = (sandbox.toolbox_proxy_url ?? "").replace(/\/+$/, "");
    if (!url.startsWith("https://"))
      throw new Error(`Daytona gave no safe address for sandbox ${sandbox.id}`);
    const filled = url.replace(/\{sandbox_?id\}/i, sandbox.id);
    this.retry = retry;
    this.api = new Api(filled === url ? `${url}/${sandbox.id}` : filled, token, retry);
  }

  private readonly retry: RetryOptions;

  /** Starts a command exactly once: the tag, which must be new, finds it if the answer gets lost. */
  async start(argv: readonly string[], tag: string, timeoutMs = 0): Promise<Process> {
    return createOnce(
      async () =>
        (
          await this.api.json<Process>("POST", "/processes?waitMs=1000", {
            argv,
            tag,
            timeoutMs,
            cwd: "/",
            stdin: "closed",
          })
        ).body,
      async () =>
        (await this.api.json<{ items: Process[] }>("GET", `/processes?${query({ tag })}`)).body
          .items[0],
      this.retry,
    );
  }

  async process(id: string): Promise<Process> {
    return (await this.api.json<Process>("GET", `/processes/${id}`)).body;
  }

  /** Waits for a command to end, for at most this long. */
  async wait(id: string, timeoutMs: number): Promise<void> {
    await this.api.json("GET", `/processes/${id}/wait?${query({ timeoutMs })}`);
  }

  async logs(id: string, cursor?: string): Promise<LogPage> {
    const q = query({ limit: 5000, encoding: "base64", ...(cursor ? { cursor } : {}) });
    return (await this.api.json<LogPage>("GET", `/processes/${id}/logs?${q}`)).body;
  }

  async upload(path: string, data: Buffer): Promise<void> {
    const form = new FormData();
    form.set("file", new Blob([new Uint8Array(data)]), "file");
    await this.api.raw("POST", `/files/upload?${query({ path, atomic: true })}`, { body: form });
  }

  async download(path: string): Promise<Buffer> {
    const res = await this.api.raw("GET", `/files/download?${query({ path })}`);
    return Buffer.from(await res.arrayBuffer());
  }
}
