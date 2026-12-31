import { afterEach, describe, expect, it, vi } from "vitest";
import { GitHub } from "../src/github/client.js";
import { GitHubHost } from "../src/github/host.js";
import { GitLab, GitLabHost } from "../src/gitlab/host.js";
import { Linear } from "../src/linear/host.js";
import { CommandError, run, type Exec, type ExecResult } from "../src/util/exec.js";
import { isHostFailure, isTemporary, retryingFetch, withRetries } from "../src/util/retry.js";

const HOST = "https://api.github.com";

/** A failed fetch as Node reports it. */
const broken = (code: string, syscall?: string): TypeError =>
  new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code, syscall }) });

/** A fetch that gives each answer in turn, then the last for ever. */
function answers(...all: (Response | Error)[]) {
  const seen: string[] = [];
  const slept: number[] = [];
  const lines: string[] = [];
  let at = 0;
  const f = retryingFetch(
    { sleep: (ms) => Promise.resolve(void slept.push(ms)), log: (l) => lines.push(l) },
    (url, init) => {
      seen.push(`${init?.method ?? "GET"} ${url instanceof Request ? url.url : String(url)}`);
      const next = all[Math.min(at, all.length - 1)] ?? new Error("nothing to answer");
      at += 1;
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next.clone());
    },
  );
  return { f, seen, slept, lines };
}

const status = (code: number, body = "", headers: Record<string, string> = {}): Response =>
  new Response(body, { status: code, headers });

describe("asking a host again", () => {
  it("waits longer each time, then gives the answer", async () => {
    const t = answers(broken("ETIMEDOUT"), status(502), broken("ECONNRESET"), status(200, "[1]"));
    expect(await new GitHub("t", HOST, t.f).get("/x")).toEqual([1]);
    expect(t.slept).toEqual([2000, 5000, 15000]);
    expect(t.lines[0]).toBe("Couldn't reach api.github.com: ETIMEDOUT: trying again in 2s");
    expect(t.lines[1]).toContain("answered with 502");
  });

  it("gives up after a few tries, with an error that says it can pass", async () => {
    for (const last of [broken("ENOTFOUND"), status(503)]) {
      const t = answers(last);
      const err: unknown = await new GitHub("t", HOST, t.f).get("/x").catch((e: unknown) => e);
      expect(t.seen).toHaveLength(5);
      expect(isTemporary(err)).toBe(true);
    }
  });

  it.each([401, 403, 404, 422])("takes %i for an answer at once", async (code) => {
    const t = answers(status(code, "no"));
    const err: unknown = await new GitHub("t", HOST, t.f).get("/x").catch((e: unknown) => e);
    expect(t.seen).toHaveLength(1);
    expect(isTemporary(err)).toBe(false);
    expect(isHostFailure(err)).toBe(true);
  });

  it("doesn't ask again when the certificate is wrong", async () => {
    const t = answers(broken("CERT_HAS_EXPIRED"));
    await expect(new GitHub("t", HOST, t.f).get("/x")).rejects.toThrow("fetch failed");
    expect(t.seen).toHaveLength(1);
  });

  it("waits as long as a busy host asks, but not for an hour", async () => {
    const soon = answers(status(429, "", { "retry-after": "40" }), status(200, "{}"));
    await new GitHub("t", HOST, soon.f).get("/x");
    expect(soon.slept).toEqual([40_000]);

    const reset = String(Math.floor(Date.now() / 1000) + 3600);
    const limited = answers(
      status(403, "API rate limit exceeded", {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": reset,
      }),
    );
    const err: unknown = await new GitHub("t", HOST, limited.f).get("/x").catch((e: unknown) => e);
    expect(limited.slept).toEqual([]);
    expect(isTemporary(err)).toBe(true);
  });

  it("only repeats a request that creates something if it can't have arrived", async () => {
    const post = (t: ReturnType<typeof answers>) =>
      new GitHub("t", HOST, t.f).request("POST", "/repos/o/r/pulls", {}).catch(() => undefined);
    const lost = answers(broken("ECONNRESET"));
    await post(lost);
    expect(lost.seen).toHaveLength(1);
    const refused = answers(broken("ETIMEDOUT", "connect"), status(201, "{}"));
    await post(refused);
    expect(refused.seen).toHaveLength(2);
  });

  it.each(["labels", "assignees"])("repeats adding %s, which twice is the same", async (what) => {
    const t = answers(broken("ECONNRESET"), status(200, "{}"));
    await new GitHub("t", HOST, t.f).request("POST", `/repos/o/r/issues/1/${what}`, {});
    expect(t.seen).toHaveLength(2);
  });

  it("repeats a GraphQL query, but not a mutation", async () => {
    const query = answers(status(502, "<html>"), status(200, '{"data":{"a":1}}'));
    expect(await new Linear("k", undefined, query.f).query("query { a }")).toEqual({ a: 1 });
    const mutation = answers(status(502, "<html>"));
    const err: unknown = await new Linear("k", undefined, mutation.f)
      .query("mutation { a }")
      .catch((e: unknown) => e);
    expect(mutation.seen).toHaveLength(1);
    expect(isTemporary(err)).toBe(true);
  });
});

describe("creating something once", () => {
  afterEach(() => vi.useRealTimers());

  const settle = async <T>(work: Promise<T>): Promise<T> => {
    await vi.advanceTimersByTimeAsync(60_000);
    return work;
  };

  it("finds the pull request a lost answer was about", async () => {
    vi.useFakeTimers();
    const pull = { number: 7, head: { ref: "ash/1-x", sha: "a" } };
    const t = answers(status(502), status(200, JSON.stringify([pull])));
    const host = new GitHubHost(new GitHub("t", HOST, t.f), { owner: "o", name: "r" });
    const made = await settle(
      host.createPull({ title: "x", head: "ash/1-x", base: "main", draft: false, body: "" }),
    );
    expect(made.number).toBe(7);
    expect(t.seen.filter((s) => s.startsWith("POST"))).toHaveLength(1);
  });

  it("comments again if the first try left nothing, even beside an old one like it", async () => {
    vi.useFakeTimers();
    const old = { id: 1, body: "Hi", created_at: "2020-01-01T00:00:00Z", html_url: "", user: null };
    const t = answers(
      broken("ECONNRESET"),
      status(200, JSON.stringify([old])),
      status(201, JSON.stringify({ ...old, id: 2 })),
    );
    const host = new GitHubHost(new GitHub("t", HOST, t.f), { owner: "o", name: "r" });
    expect((await settle(host.addComment(1, "Hi"))).id).toBe(2);
  });

  it("does the same on GitLab", async () => {
    vi.useFakeTimers();
    const mr = { iid: 4, source_branch: "b", target_branch: "main", state: "opened", labels: [] };
    const t = answers(broken("ECONNRESET"), status(200, JSON.stringify([mr])));
    const host = new GitLabHost(new GitLab("t", undefined, t.f), "g/a");
    const made = await settle(
      host.createPull({ title: "x", head: "b", base: "main", draft: false, body: "" }),
    );
    expect(made.number).toBe(4);
  });
});

describe("running git again", () => {
  const TIMEOUT =
    "fatal: unable to access 'https://github.com/o/r.git/': Failed to connect to github.com port 443 after 75003 ms: Couldn't connect to server";

  function git(...said: string[]) {
    const calls: { args: string[]; env: NodeJS.ProcessEnv | undefined }[] = [];
    const slept: number[] = [];
    const fake: Exec = (_cmd, args, o) => {
      const stderr = said[calls.length] ?? "";
      calls.push({ args: [...args], env: o?.env });
      const r: ExecResult = { code: stderr ? 128 : 0, stdout: "", stderr, timedOut: false };
      return Promise.resolve(r);
    };
    const execFn = withRetries(fake, { sleep: (ms) => Promise.resolve(void slept.push(ms)) });
    return { calls, slept, execFn };
  }

  it("tries a fetch again after a timeout, in English and never standing still for ever", async () => {
    const g = git(TIMEOUT, "error: RPC failed; curl 92 HTTP/2 stream 5 was not closed cleanly");
    await run(g.execFn, "git", ["-C", "/x", "fetch", "origin"], { env: { A: "1", LC_ALL: "de" } });
    expect(g.slept).toEqual([2000, 5000]);
    expect(g.calls[0]?.env).toMatchObject({ A: "1", LC_ALL: "C", GIT_HTTP_LOW_SPEED_TIME: "120" });
  });

  it("gives up in the end, with an error that says it can pass", async () => {
    const g = git(...Array<string>(9).fill(TIMEOUT));
    const err: unknown = await run(g.execFn, "git", ["push", "origin"]).catch((e: unknown) => e);
    expect(g.calls).toHaveLength(5);
    expect(err).toBeInstanceOf(CommandError);
    expect(isTemporary(err)).toBe(true);
  });

  it.each([
    "remote: Invalid username or token.\nfatal: Authentication failed for 'https://github.com/o/r.git/'",
    "fatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: 403",
    "git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository. the remote end hung up unexpectedly",
    " ! [rejected] fix-timed out -> fix (stale info)",
    "fatal: unable to access 'https://x/': SSL certificate problem: self-signed certificate",
  ])("takes no for an answer: %s", async (no) => {
    const g = git(no);
    const err: unknown = await run(g.execFn, "git", ["fetch", "origin"]).catch((e: unknown) => e);
    expect(g.calls).toHaveLength(1);
    expect(isTemporary(err)).toBe(false);
    expect(isHostFailure(err)).toBe(true);
  });

  it("leaves commands that stay on this machine alone", async () => {
    const g = git("fatal: Connection timed out");
    await g.execFn("git", ["-C", "/x", "commit", "-m", "fetch"]);
    expect(g.calls).toHaveLength(1);
    expect(g.calls[0]?.env).toBeUndefined();
  });
});
