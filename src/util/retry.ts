/**
 * Trying again when a code host or tracker can't be reached for a moment. Only
 * failures that can pass by themselves are tried again: one that says no, such
 * as a refused sign-in, says it at once.
 */

import { CommandError, type Exec } from "./exec.js";

/** The waits between tries, in milliseconds. One more try follows the last. */
const WAITS = [2_000, 5_000, 15_000, 30_000];
/** How long one request may take. */
const REQUEST_MS = 60_000;

export interface RetryOptions {
  log?: (line: string) => void;
  waits?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
  /** How long one request may take, in milliseconds. */
  requestMs?: number;
}

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** A host answered a request with an error. */
export class HostError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** A host couldn't be reached, or stopped answering part way. */
export class UnreachableError extends Error {
  override name = "UnreachableError";
  constructor(
    message: string,
    /** The request may have arrived, so what it asks for may have been done. */
    readonly mayHaveArrived: boolean,
    cause: unknown,
  ) {
    super(message, { cause });
  }
}

const NEVER_ARRIVED = [
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
  "UND_ERR_CONNECT_TIMEOUT",
];
const BROKE_OFF = [
  "ECONNRESET",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EPIPE",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
];

/** What a failed fetch says about the network, or undefined if it isn't a passing problem. */
function unreachable(err: unknown, url: string): UnreachableError | undefined {
  const host = new URL(url).host;
  let e = err;
  for (let depth = 0; e instanceof Error && depth < 5; depth += 1) {
    if (e.name === "TimeoutError") {
      return new UnreachableError(`${host} didn't answer in time`, true, err);
    }
    const { code, syscall } = e as NodeJS.ErrnoException;
    // Several addresses were tried, and each has an error of its own.
    const first: unknown = e instanceof AggregateError ? e.errors[0] : undefined;
    const connecting =
      syscall === "connect" ||
      (first instanceof Error && (first as NodeJS.ErrnoException).syscall === "connect");
    if (code && [...NEVER_ARRIVED, ...BROKE_OFF].includes(code)) {
      const arrived = !connecting && !NEVER_ARRIVED.includes(code);
      return new UnreachableError(`Couldn't reach ${host}: ${e.message || code}`, arrived, err);
    }
    e = first ?? e.cause;
  }
  return undefined;
}

const PASSING = [408, 429, 500, 502, 503, 504];
const RATE_LIMIT = /rate ?limit/i;

/** Whether a request can be sent twice and come to the same as once. */
function repeatable(url: string, init: RequestInit | undefined): boolean {
  if ((init?.method ?? "GET") !== "POST") return true;
  const path = new URL(url).pathname;
  // Adding labels or people an issue already has changes nothing.
  if (/\/issues\/\d+\/(labels|assignees)$/.test(path)) return true;
  // A search in Azure Boards, which takes its query in the body.
  if (path.endsWith("/_apis/wit/wiql")) return true;
  // Writing the same file again leaves the same file.
  if (path.endsWith("/files/upload")) return true;
  return (
    path.endsWith("/graphql") &&
    typeof init?.body === "string" &&
    !/^\{"query":"\s*mutation\b/.test(init.body)
  );
}

/** How long a host asks to be left alone, in milliseconds. */
function askedToWait(headers: Headers): number | undefined {
  const after = Number(headers.get("retry-after") ?? NaN);
  if (after >= 0) return after * 1000;
  const reset = Number(headers.get("x-ratelimit-reset") ?? NaN);
  return headers.get("x-ratelimit-remaining") === "0" && reset > 0
    ? Math.max(0, reset * 1000 - Date.now())
    : undefined;
}

/**
 * A fetch that tries again when the host can't be reached, is failing or asks
 * for a moment. A request that creates something is only sent again when the
 * first can't have been acted on; see `createOnce` for the rest.
 */
export function retryingFetch(
  opts: RetryOptions = {},
  fetchFn: typeof fetch = (...args) => fetch(...args),
): typeof fetch {
  const { log, waits = WAITS, sleep = pause, requestMs = REQUEST_MS } = opts;
  return async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const again = repeatable(url, init);
    for (let n = 0; ; n += 1) {
      let wait = waits[n];
      let why: string;
      try {
        const res = await fetchFn(input, { ...init, signal: AbortSignal.timeout(requestMs) });
        // Read here, so that an answer that breaks off counts as a failed try.
        const body = await res.arrayBuffer();
        const { status, headers } = res;
        const limited =
          status === 429 ||
          (status === 403 &&
            (headers.has("retry-after") || RATE_LIMIT.test(Buffer.from(body).toString())));
        const asked = limited || status === 503 ? askedToWait(headers) : undefined;
        if (wait !== undefined && asked !== undefined) wait = Math.max(wait, asked);
        const worth = limited || (again && PASSING.includes(status));
        // Asked to wait for longer than this is worth: say so, for whoever can come back later.
        if (!worth || wait === undefined || wait > 2 * Math.max(...waits)) {
          return new Response([204, 205, 304].includes(status) ? null : body, { status, headers });
        }
        why = `${new URL(url).host} answered with ${String(status)}`;
      } catch (err) {
        const problem = unreachable(err, url);
        if (!problem) throw err;
        if (wait === undefined || (problem.mayHaveArrived && !again)) throw problem;
        why = problem.message;
      }
      log?.(`${why}: trying again in ${String(Math.ceil(wait / 1000))}s`);
      await sleep(wait);
    }
  };
}

/** Git commands that talk to another repository, which is usually a code host's. */
const REMOTE = ["fetch", "push", "clone", "ls-remote"];

function isRemoteGit(cmd: string, args: readonly string[]): boolean {
  if (cmd !== "git") return false;
  let i = 0;
  while (args[i]?.startsWith("-")) i += args[i] === "-C" || args[i] === "-c" ? 2 : 1;
  return REMOTE.includes(args[i] ?? "");
}

/** Git's words for a no, which can come with words that also mean a broken connection. */
const REFUSED =
  /authentication failed|could not read (username|password)|permission denied|repository not found|returned error: 4(?!08|29)\d\d|HTTP 4(?!08|29)\d\d|\[rejected\]|\[remote rejected\](?!.*internal server error)|certificate (problem|verif)/i;
const BROKEN =
  /could not resolve host|name resolution|(failed|couldn't|could not) (to )?connect|timed out|(gateway|connection|operation) time-?out|connection (was )?(reset|refused|closed|aborted)|network is unreachable|no route to host|too slow|early EOF|unexpected disconnect|hung up unexpectedly|RPC failed|empty reply|(recv|send) failure|SSL_ERROR_SYSCALL|SSL_connect|gnutls_handshake|TLS connection was non-properly|not closed cleanly|returned error: (408|429|5\d\d)|HTTP (408|429|5\d\d)|internal server error/i;

const brokeOff = (stderr: string): boolean => BROKEN.test(stderr) && !REFUSED.test(stderr);

/**
 * Wraps an Exec so git tries again when the code host can't be reached. Git
 * says so only in words, so they are asked for in English. A transfer that
 * has stood still for two minutes is given up, or it could hang for ever.
 */
export function withRetries(execFn: Exec, opts: RetryOptions = {}): Exec {
  const { log, waits = WAITS, sleep = pause } = opts;
  return async (cmd, args, o = {}) => {
    if (!isRemoteGit(cmd, args)) return execFn(cmd, args, o);
    const env = {
      GIT_HTTP_LOW_SPEED_LIMIT: "1",
      GIT_HTTP_LOW_SPEED_TIME: "120",
      ...(o.env ?? process.env),
      LC_ALL: "C",
    };
    for (let n = 0; ; n += 1) {
      const r = await execFn(cmd, args, { ...o, env });
      const wait = waits[n];
      if (r.code === 0 || r.timedOut || wait === undefined || !brokeOff(r.stderr)) return r;
      const said = r.stderr.trim().split("\n").find(brokeOff) ?? "git broke off";
      log?.(`${said}: trying again in ${String(Math.ceil(wait / 1000))}s`);
      await sleep(wait);
    }
  };
}

/** Whether something failed for a reason that can pass by itself. */
export function isTemporary(err: unknown): boolean {
  if (err instanceof UnreachableError) return true;
  if (err instanceof HostError) return PASSING.includes(err.status) || RATE_LIMIT.test(err.message);
  return (
    err instanceof CommandError && isRemoteGit(err.cmd, err.args) && brokeOff(err.result.stderr)
  );
}

/** Whether something failed because of a code host or tracker, for now or for good. */
export function isHostFailure(err: unknown): boolean {
  return (
    err instanceof UnreachableError ||
    err instanceof HostError ||
    (err instanceof CommandError && isRemoteGit(err.cmd, err.args))
  );
}

/**
 * Creates something on a host exactly once. If the answer got lost, it looks
 * for the thing before it asks again.
 */
export async function createOnce<T>(
  create: () => Promise<T>,
  find: () => Promise<T | undefined>,
  opts: RetryOptions = {},
): Promise<T> {
  const { waits = [2_000, 10_000], sleep = pause } = opts;
  for (let n = 0; ; n += 1) {
    try {
      return await create();
    } catch (err) {
      const unsure =
        err instanceof UnreachableError
          ? err.mayHaveArrived
          : err instanceof HostError && err.status !== 429 && PASSING.includes(err.status);
      if (!unsure) throw err;
      await sleep(waits[n] ?? 0);
      const made = await find();
      if (made !== undefined) return made;
      if (n >= waits.length) throw err;
    }
  }
}

/** The comment with this text, if it was made since a time, give or take the clocks' difference. */
export function sameComment<T extends { body: string | null; created_at: string }>(
  comments: readonly T[],
  body: string,
  since: number,
): T | undefined {
  const text = (s: string | null): string => (s ?? "").replace(/\r\n/g, "\n").trim();
  return comments.findLast(
    (c) => text(c.body) === text(body) && Date.parse(c.created_at) > since - 60_000,
  );
}
