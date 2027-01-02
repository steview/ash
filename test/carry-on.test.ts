import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitHubError } from "../src/github/client.js";
import type { CiJob } from "../src/hosts/ci.js";
import type { Comment, Hosts, LabelChange, NewPull, PullRequest } from "../src/hosts/types.js";
import { updateMirror } from "../src/run/machine.js";
import { Progress } from "../src/run/progress.js";
import type { TicketHistory } from "../src/hosts/trust.js";
import { runTicket, type RunOptions, type RunRecord } from "../src/run/run.js";
import { exec, run, type Exec } from "../src/util/exec.js";
import { parseRun, runLocally } from "./fake-container.js";

const down = (): Error => new GitHubError(503, "POST", "/x", "Unavailable");
const TIMED_OUT = "fatal: unable to access 'https://x/': Failed to connect to x port 443";

/** Whole runs that a code host cuts short, and the runs that carry on from them. */
describe("carrying on after the code host stopped a run", { timeout: 30_000 }, () => {
  let dir: string;
  let origin: string;
  let work: string;
  let labels: string[];
  let comments: Comment[];
  let written: TicketHistory["written"];
  let onPull: Comment[];
  let opened: NewPull[];
  let bodies: string[];
  let pull: PullRequest | undefined;
  /** What each container was asked to do, such as "build" or "check". */
  let did: string[];
  let lines: string[];
  /** How often each call fails before it works: a host method, or "git push" and the like. */
  let fails: Record<string, number>;
  let failure: () => Error;
  let config: string;
  /** What the project's own CI says of the pull request, and of its base. */
  let ci: { own: CiJob[]; base: CiJob[] };

  const git = (...args: string[]) =>
    run(exec, "git", ["-C", work, "-c", "user.name=Ada", "-c", "user.email=a@x", ...args]);
  const failing = (what: string): boolean => {
    if (!fails[what]) return false;
    fails[what] -= 1;
    return true;
  };

  const start = async (extra = ""): Promise<void> => {
    config = `egress: { mode: 'off' }\nsecurity: { secrets: false, dependencies: false }\ncommits: { name: A, email: a@x.y }\n${extra}`;
    await mkdir(join(work, ".ash"));
    await writeFile(join(work, ".ash", "config.yml"), config);
    await writeFile(join(work, ".ash", "Containerfile"), "FROM scratch\n");
    await writeFile(join(work, ".ash", "check"), "#!/bin/sh\necho checked\n", { mode: 0o755 });
    await git("add", "--all");
    await git("commit", "--quiet", "--message", "Start");
    await git("push", "--quiet", "origin", "main");
  };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ash-carry-on-"));
    origin = join(dir, "origin.git");
    work = join(dir, "work");
    await run(exec, "git", ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
    await run(exec, "git", ["clone", "--quiet", origin, work]);
    await git("checkout", "--quiet", "-B", "main");
    labels = [];
    comments = [];
    written = [];
    onPull = [];
    opened = [];
    bodies = [];
    pull = undefined;
    did = [];
    lines = [];
    fails = {};
    failure = down;
    ci = { own: [], base: [] };
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  const execFn: Exec = async (cmd, args, opts) => {
    if (cmd !== "docker") {
      const remote = args.find((a) => ["push", "fetch", "clone"].includes(a));
      if (cmd === "git" && remote && args.includes(origin) && failing(`git ${remote}`)) {
        return { code: 128, stdout: "", stderr: TIMED_OUT, timedOut: false };
      }
      return exec(cmd, args, opts);
    }
    const r = parseRun(args);
    if (!r?.mounts.length) return { code: 0, stdout: "", stderr: "", timedOut: false };
    const role = r.env.find((e) => e.startsWith("ASH_ROLE="))?.slice(9);
    if (role) did.push(role);
    return runLocally(r, opts);
  };

  let clock = 0;
  const comment = (to: Comment[], body: string, login = "ash"): Comment => {
    clock += 1;
    const created_at = new Date(Date.UTC(2026, 11, 28, 10, clock)).toISOString();
    const c = { id: clock, body, created_at, html_url: `at:${String(clock)}`, user: { login } };
    to.push(c);
    return c;
  };
  const call =
    <A extends unknown[], T>(what: string, f: (...args: A) => T) =>
    async (...args: A): Promise<Awaited<T>> => {
      if (failing(what)) throw failure();
      return await f(...args);
    };
  const hosts = (): Hosts =>
    ({
      tracker: {
        name: "o/r",
        ticketName: (n: number) => `#${String(n)}`,
        branchKey: String,
        closingLine: () => "Closes #5",
        getIssue: call("getIssue", () => ({
          number: 5,
          title: "Add a",
          body: "",
          state: "open",
          labels: labels.map((name) => ({ name })),
        })),
        listComments: call("listComments", () => [...comments]),
        history: call("history", () => ({
          released: [{ at: "2026-12-28T09:00:00Z", by: "ada", canWrite: true }],
          written,
        })),
        ensureLabels: call("ensureLabels", () => undefined),
        setLabels: call("setLabels", (_n: number, c: LabelChange) => {
          labels = labels.filter((l) => !c.remove?.includes(l)).concat(c.add ?? []);
        }),
        addComment: call("addComment", (_n: number, body: string) => comment(comments, body)),
      },
      forge: {
        kind: "github",
        path: "o/r",
        cloneUrl: origin,
        fileUrl: () => "",
        pullCi: () => Promise.resolve(ci.own),
        branchCi: () => Promise.resolve(ci.base),
        openPulls: call("openPulls", () => (pull ? [pull] : [])),
        getPull: call("getPull", () => pull),
        conversation: call("conversation", () => ({
          comments: [...onPull],
          reviews: [],
          lineComments: [],
        })),
        createPull: call("createPull", (p: NewPull) => {
          opened.push(p);
          return { number: 8, html_url: "https://x/pull/8" };
        }),
        setPullBody: call("setPullBody", (_n: number, body: string) => {
          bodies.push(body);
          if (pull) pull.body = body;
        }),
        labelPull: call("labelPull", () => undefined),
        commentOnPull: call("commentOnPull", (_n: number, body: string) => comment(onPull, body)),
      },
    }) as unknown as Hosts;

  const approve = "printf 'VERDICT: approve\\n## Evidence\\n- a.txt:1, test t\\n'";
  const script = `case $ASH_ROLE in
    plan) printf '## Digest\\nx\\n## Detail\\ny\\n' > /ash/out/plan.md ;;
    build) echo a >> a.txt; echo Added a > /ash/out/summary.md; echo Done > /ash/out/reply.md ;;
    code_review) touch stray; ${approve} > /ash/out/review-code_review.md ;;
    correctness_review) ${approve} > /ash/out/review-correctness_review.md ;;
  esac`;
  const go = (opts: Partial<RunOptions> = {}): Promise<RunRecord> =>
    runTicket(
      hosts(),
      execFn,
      { owner: "o", repo: "r", number: 5 },
      {
        home: join(dir, "home"),
        publish: true,
        skipPlan: true,
        env: {},
        agentOverride: { provider: "script", script },
        log: (l) => lines.push(l),
        ...opts,
      },
    );
  const serve = { comesBack: true };
  const again = { comesBack: true, carryOn: true };
  const all = ["baseline", "build", "check", "code_review", "correctness_review"];
  const inOrigin = (...args: string[]) => run(exec, "git", ["-C", origin, ...args]);

  it("pushes the finished branch without building, checking or reviewing it again", async () => {
    await start();
    labels = ["ash:go"];
    fails = { "git push": 1 };
    await expect(go(serve)).rejects.toThrow("Failed to connect");
    expect(did).toEqual(all);
    expect(labels).toEqual(["ash:working"]);
    expect(comments).toEqual([]);

    // The base moving on doesn't throw the work away.
    await git("commit", "--quiet", "--allow-empty", "--message", "Other work");
    await git("push", "--quiet", "origin", "main");
    did = [];
    const record = await go(again);
    expect(did).toEqual([]);
    expect(record.outcome).toBe("pr-opened");
    expect(record.agents.map((a) => a.role)).toEqual([
      "build",
      "code_review",
      "correctness_review",
    ]);
    expect(await inOrigin("show", "ash/5-add-a:a.txt")).toBe("a");
    expect(await inOrigin("log", "--format=%s", "ash/5-add-a")).not.toContain("Other work");
    expect(opened).toHaveLength(1);
    expect(opened[0]?.draft).toBe(false);
    expect(opened[0]?.body).toContain("Added a");
    expect(opened[0]?.body).toContain("Ash discarded changes this reviewer made");
    expect(labels).toEqual(["ash:pr-open"]);
    await expect(readFile(join(record.folder, "progress.json"))).rejects.toThrow("ENOENT");
  });

  it.each(["createPull", "setLabels"])("does nothing twice when %s fails", async (what) => {
    await start();
    fails = { [what]: 0 };
    const real = hosts;
    // Labels are set as a run starts too: fail only once the pull request is open.
    const h = real();
    const setLabels = h.tracker.setLabels.bind(h.tracker);
    h.tracker.setLabels = async (n, c) => {
      if (what === "setLabels" && c.add?.includes("ash:pr-open") && !labels.includes("failed")) {
        labels.push("failed");
        throw down();
      }
      await setLabels(n, c);
    };
    if (what === "createPull") fails.createPull = 1;
    const once = (opts: Partial<RunOptions>) =>
      runTicket(
        h,
        execFn,
        { owner: "o", repo: "r", number: 5 },
        {
          home: join(dir, "home"),
          publish: true,
          skipPlan: true,
          env: {},
          agentOverride: { provider: "script", script },
          ...opts,
        },
      );
    await expect(once(serve)).rejects.toThrow("503");
    did = [];
    // A comment that arrives now is for the next run: this one is already public.
    comment(comments, "Nice", "ada");
    expect((await once(again)).outcome).toBe("pr-opened");
    expect(did).toEqual([]);
    expect(opened).toHaveLength(1);
    expect(labels).toContain("ash:pr-open");
  });

  it("tells the ticket when nothing comes back by itself, and carries on at ash:go", async () => {
    await start();
    failure = () => new GitHubError(401, "POST", "/x", "Bad credentials");
    fails = { createPull: 1 };
    await expect(go(serve)).rejects.toThrow("Bad credentials");
    expect(labels).toEqual(["ash:needs-human"]);
    expect(comments.at(-1)?.body).toContain("Ash kept what it finished");

    did = [];
    expect((await go({ byHand: true })).outcome).toBe("waiting");
    labels.push("ash:go");
    expect((await go()).outcome).toBe("pr-opened");
    expect(did).toEqual([]);
  });

  it("starts again when someone comments first, with what they and others said", async () => {
    await start();
    comment(comments, "Use tabs", "ada");
    fails = { "git push": 1 };
    await expect(go()).rejects.toThrow("Failed to connect");
    comment(comments, "Use b, not a", "ada");
    labels.push("ash:go");
    did = [];
    const record = await go();
    expect(did).toEqual(all);
    const feedback = await readFile(join(record.folder, "in", "feedback.md"), "utf8");
    expect(feedback).toContain("Use tabs");
    expect(feedback).toContain("Use b, not a");
    expect(feedback).not.toContain("Ash failed");
  });

  it("starts again after a failure that wasn't the code host's", async () => {
    await start();
    failure = () => new Error("disk full");
    fails = { createPull: 1 };
    await expect(go(serve)).rejects.toThrow("disk full");
    expect(comments.at(-1)?.body).not.toContain("kept");
    labels = ["ash:go"];
    did = [];
    await go();
    expect(did).toEqual(all);
  });

  it.each([false, true])(
    "says that it failed if it was cut off as it did (comment there already: %s)",
    async (there) => {
      await start();
      labels = ["ash:working"];
      const folder = join(dir, "home", "runs", "o-r-5");
      const at = Date.parse("2026-12-28T10:00:00Z");
      const left = { phase: "build", branch: "x", basis: "", feedback: "", answers: "" } as const;
      await (
        await Progress.start(folder, { ...left, pullFeedback: "" })
      ).stop(false, { error: "disk full", at });
      if (there) comment(comments, "<!-- ash:note -->\nAsh failed: disk full");
      const record = await go(again);
      expect(record.outcome).toBe("failed");
      expect(comments).toHaveLength(1);
      expect(comments[0]?.body).toContain("disk full");
      expect(labels).toEqual(["ash:needs-human"]);
      expect(did).toEqual([]);
      await expect(readFile(join(folder, "progress.json"))).rejects.toThrow("ENOENT");
    },
  );

  it("asks for a plan's approval again rather than drop a ticket whose progress is lost", async () => {
    await start();
    comment(comments, "<!-- ash:plan -->\nThe plan");
    labels = ["ash:working"];
    expect((await go({ ...again, skipPlan: false })).outcome).toBe("waiting");
    expect(labels).toEqual(["ash:plan-review"]);
  });

  it("says so when it can't carry on because someone else changed the ticket", async () => {
    await start();
    labels = ["ash:go"];
    fails = { "git push": 1 };
    await expect(go(serve)).rejects.toThrow("Failed to connect");
    written = [{ at: "2026-12-28T12:00:00Z", by: "visitor", canWrite: false }];
    did = [];
    for (let n = 0; n < 2; n += 1) {
      labels = ["ash:working"];
      expect((await go(again)).outcome).toBe("waiting");
      expect(labels).toEqual(["ash:needs-human"]);
    }
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain("visitor");
    expect(did).toEqual([]);
  });

  it("gets past what a git that was cut off left behind", async () => {
    await start();
    fails = { "git push": 1 };
    await expect(go(serve)).rejects.toThrow("Failed to connect");
    const store = join(dir, "home", "runs", "o-r-5", "commits.git");
    const mirror = join(dir, "home", "mirrors", "o", "r.git");
    const step = (await readdir(join(store, "refs", "ash", "steps")))[0] ?? "";
    await writeFile(join(store, "refs", "ash", "steps", `${step}.lock`), "");
    await writeFile(join(store, "packed-refs.lock"), "");
    // Halfway through its first clone, a mirror has no settings yet.
    await writeFile(join(mirror, "config"), "[core]\n\tbare = true\n");
    expect((await go(again)).outcome).toBe("pr-opened");
    expect(await readdir(store)).not.toContain("packed-refs.lock");
    expect(await run(exec, "git", ["-C", mirror, "remote"])).toBe("origin");
  });

  it("keeps the mirror it has when the code host can't be reached", async () => {
    await start();
    const forge = { kind: "github", path: "o/r", cloneUrl: origin } as const;
    const mirror = await updateMirror(exec, join(dir, "home"), forge);
    const away: Exec = (cmd, args, opts) =>
      args.includes("fetch")
        ? Promise.resolve({ code: 128, stdout: "", stderr: TIMED_OUT, timedOut: false })
        : exec(cmd, args, opts);
    await expect(updateMirror(away, join(dir, "home"), forge)).rejects.toThrow("Failed to connect");
    expect(await run(exec, "git", ["-C", mirror, "rev-parse", "main"])).toHaveLength(40);
  });

  it("posts a plan it couldn't post, and never takes that for its approval", async () => {
    await start();
    labels = ["ash:go"];
    fails = { addComment: 1 };
    await expect(go({ ...serve, skipPlan: false })).rejects.toThrow("503");
    did = [];
    expect((await go({ ...again, skipPlan: false })).outcome).toBe("plan-posted");
    expect(did).toEqual([]);
    expect(labels).toEqual(["ash:plan-review"]);
    expect((await go({ ...again, skipPlan: false })).outcome).toBe("waiting");
  });

  /** Ash's own open pull request, from a run before this one. */
  const openPull = async (): Promise<{ sha: string; now: () => Promise<void> }> => {
    await git("checkout", "--quiet", "-B", "ash/5-add-a", "main");
    await writeFile(join(work, "a.txt"), "first\n");
    await git("add", "--all");
    await git("commit", "--quiet", "--message", "First");
    await git("push", "--quiet", "--force", "origin", "ash/5-add-a");
    const sha = await git("rev-parse", "HEAD");
    await git("checkout", "--quiet", "main");
    const now = async (): Promise<void> => {
      pull = {
        number: 8,
        html_url: "https://x/pull/8",
        title: "Add a",
        body: pull?.body ?? "",
        draft: false,
        created_at: "2026-12-28T09:00:00Z",
        base: { ref: "main", sha: "" },
        head: { ref: "ash/5-add-a", sha: await inOrigin("rev-parse", "ash/5-add-a") },
      };
    };
    pull = undefined;
    onPull = [];
    bodies = [];
    return { sha, now };
  };

  it.each(["git push", "setPullBody", "commentOnPull"])(
    "finishes its answer on a pull request after %s failed",
    async (what) => {
      await start();
      const { sha, now } = await openPull();
      await now();
      comment(onPull, "Bigger", "ada");
      labels = ["ash:pr-open", "ash:go"];
      did = [];
      fails = { [what]: 1 };
      await expect(go(serve)).rejects.toThrow(/503|Failed to connect/);
      expect(did).toEqual(all);
      await now();
      did = [];
      expect((await go(again)).outcome).toBe("pr-updated");
      expect(did).toEqual([]);
      expect(bodies).toHaveLength(1);
      expect(onPull).toHaveLength(2);
      expect(onPull[1]?.body).toContain("Done");
      expect(await inOrigin("show", "ash/5-add-a:a.txt")).toBe("first\na");
      expect(bodies[0]).toContain(`${sha}..${await inOrigin("rev-parse", "ash/5-add-a")}`);
    },
  );

  describe("when the project's own CI failed on the pull request", () => {
    const failed = (name: string, log: string): CiJob => ({
      name,
      state: "failed",
      url: `https://ci/${name}`,
      log: () => Promise.resolve(log),
    });
    /** Notes which roles can see CI's log, and builds only if it is told to. */
    const seeing = (builds: boolean): string =>
      `[ -f /ash/in/ci.md ] && echo "$ASH_ROLE" >> /ash/out/saw-ci
      cp /ash/in/ci.md /ash/out/ci-copy 2>/dev/null
      ${builds ? "" : "[ $ASH_ROLE = build ] && { echo It was down > /ash/out/reply.md; exit 0; }"}
      ${script}`;
    const serveWith = (builds: boolean) =>
      go({ ...serve, agentOverride: { provider: "script", script: seeing(builds) } });

    beforeEach(async () => {
      await start();
      const { now } = await openPull();
      await now();
      labels = ["ash:pr-open"];
      did = [];
      ci.own = [failed("test", "expected 1, got 2"), failed("old", "always")];
      ci.base = [failed("old", "always")];
    });

    it("has the builder fix it, through the usual gate and reviews", async () => {
      const record = await serveWith(true);
      expect(record.outcome).toBe("pr-updated");
      expect(did).toEqual(all);
      expect(record.ci).toEqual({ pull: 8, sha: pull?.head.sha });
      expect(await inOrigin("show", "ash/5-add-a:a.txt")).toBe("first\na");
      expect(onPull[0]?.body).toContain("Done");
      // Only the builder reads what CI printed.
      expect(await readFile(join(record.folder, "out", "saw-ci"), "utf8")).toBe("build\n");
      const told = await readFile(join(record.folder, "out", "ci-copy"), "utf8");
      expect(told).toContain("expected 1, got 2");
      expect(told).not.toContain("always");
      expect(told).toMatch(/fail on `main` too.*`old`/);
    });

    it("asks a person when the builder finds nothing to change", async () => {
      const record = await serveWith(false);
      expect(onPull[0]?.body).toContain("It was down");
      expect(labels).toContain("ash:needs-human");
      expect(labels).toContain("ash:pr-open");
      expect(comments.at(-1)?.body).toContain("The project's CI still fails");
      expect(comments.at(-1)?.body).toContain("[`test`](https://ci/test)");
      expect(record.stop?.kind).toBe("CI");
      expect(did).toEqual(["baseline", "build"]);
    });

    it("has nothing to do when only the base's failures are left", async () => {
      ci.own = [failed("old", "always")];
      expect((await serveWith(true)).outcome).toBe("waiting");
      expect(did).toEqual([]);
    });

    it("still acts on comments when CI can't be read", async () => {
      ci = {
        get own(): CiJob[] {
          throw new Error("not allowed");
        },
        base: [],
      };
      comment(onPull, "Bigger", "ada");
      labels.push("ash:go");
      expect((await serveWith(true)).outcome).toBe("pr-updated");
      expect(lines).toContain("Could not read the project's CI: not allowed");
    });
  });
});

describe("carrying on with a cloud session", () => {
  afterEach(() => vi.unstubAllGlobals());

  /** A project whose sessions are fresh clones here, and Ash's runs of its ticket. */
  const project = async () => {
    const dir = await mkdtemp(join(tmpdir(), "ash-carry-on-cloud-"));
    const origin = join(dir, "origin.git");
    const work = join(dir, "work");
    const git = (at: string, ...args: string[]) =>
      run(exec, "git", ["-C", at, "-c", "user.name=Ada", "-c", "user.email=a@x", ...args]);
    await run(exec, "git", ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
    await run(exec, "git", ["clone", "--quiet", origin, work]);
    await git(work, "checkout", "--quiet", "-B", "main");
    await mkdir(join(work, ".ash"));
    await writeFile(
      join(work, ".ash", "config.yml"),
      "sandbox: claude-cloud\ncloud: { routine: trig_a }\nsecurity: { secrets: false, dependencies: false }\n",
    );
    await writeFile(join(work, ".ash", "check"), "#!/bin/sh\n", { mode: 0o755 });
    await git(work, "add", "--all");
    await git(work, "commit", "--quiet", "--message", "Start");
    await git(work, "push", "--quiet", "origin", "main");

    // The session's own git can't push at first either.
    const bin = join(dir, "bin");
    await mkdir(bin);
    const real = (await run(exec, "which", ["git"])).trim();
    await writeFile(
      join(bin, "git"),
      `#!/bin/sh\ncase " $* " in *" push "*) [ -f "$ASH_DIR.pushed" ] || { touch "$ASH_DIR.pushed"; exit 128; } ;; esac\nexec ${real} "$@"\n`,
      { mode: 0o755 },
    );

    const fired: string[] = [];
    let away = false;
    /** As if Ash was killed: whatever it asks for from then on, it never hears back. */
    const state = { dies: "", dead: false };
    const never = new Promise<never>(() => undefined);
    // Each session is a fresh clone that runs the payload's two commands around a stand-in agent.
    vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
      const { text } = JSON.parse(init.body) as { text: string };
      const step = /step (\S+) on/.exec(text)?.[1] ?? "";
      fired.push(step);
      const box = join(dir, `session-${String(fired.length)}`);
      await run(exec, "git", ["clone", "--quiet", origin, box]);
      const env = {
        ...process.env,
        ASH_DIR: `${box}-ash`,
        ASH_WAITS: "0 0",
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        ASH_WORKSPACE: `${box}-workspace`,
        GIT_AUTHOR_NAME: "S",
        GIT_AUTHOR_EMAIL: "s@x",
        GIT_COMMITTER_NAME: "S",
        GIT_COMMITTER_EMAIL: "s@x",
      };
      const first = /First command:\n```\n(.*)\n```/.exec(text)?.[1] ?? "";
      await run(exec, "bash", ["-c", first.replaceAll("/tmp/ash-start.sh", `${box}-start.sh`)], {
        cwd: box,
        env,
      });
      if (step.endsWith("build")) await writeFile(join(box, "a.txt"), "a\n");
      const role = /(code-review|correctness-review)$/.exec(step)?.[1]?.replace("-", "_");
      if (role)
        await writeFile(
          join(`${box}-ash`, "out", `review-${role}.md`),
          "VERDICT: approve\n## Evidence\n- a.txt:1\n",
        );
      await run(exec, "bash", [join(`${box}-ash`, "finish.sh")], { cwd: box, env });
      if (step.endsWith("code-review") && fired.length === 2) {
        if (!state.dies) away = true;
        if (state.dies === "before it knew") {
          state.dead = true;
          return never;
        }
        if (state.dies === "as it waited") state.dead = true;
      }
      return new Response('{"claude_code_session_id":"s","claude_code_session_url":"https://s"}');
    });
    const flaky: Exec = (cmd, args, opts) => {
      if (state.dead) return never;
      return away && cmd === "git" && ["fetch", "push"].some((a) => args.includes(a))
        ? Promise.resolve({ code: 128, stdout: "", stderr: TIMED_OUT, timedOut: false })
        : exec(cmd, args, opts);
    };
    const opened: NewPull[] = [];
    const hosts = {
      tracker: {
        name: "o/r",
        ticketName: (n: number) => `#${String(n)}`,
        branchKey: String,
        closingLine: () => "",
        getIssue: () =>
          Promise.resolve({ number: 5, title: "Add a", body: "", state: "open", labels: [] }),
        listComments: () => Promise.resolve([]),
        history: () => Promise.resolve({ released: [], written: [] }),
        ensureLabels: () => Promise.resolve(),
        setLabels: () => Promise.resolve(),
      },
      forge: {
        kind: "github",
        path: "o/r",
        cloneUrl: origin,
        fileUrl: () => "",
        createPull: (p: NewPull) => {
          opened.push(p);
          return Promise.resolve({ number: 8, html_url: "https://x/pull/8" });
        },
      },
    } as unknown as Hosts;
    const go = (carryOn: boolean) =>
      runTicket(
        hosts,
        flaky,
        { owner: "o", repo: "r", number: 5 },
        {
          home: join(dir, "home"),
          publish: true,
          skipPlan: true,
          cloudPollMs: 10,
          comesBack: true,
          carryOn,
          env: { ASH_ROUTINE_TOKEN: "t" },
        },
      );
    return {
      dir,
      origin,
      git,
      fired,
      opened,
      state,
      go,
      isAway: () => away,
      back: () => (away = false),
    };
  };

  it("reads the results of a session that finished while the forge was away", async () => {
    const { dir, origin, git, fired, go, isAway, back } = await project();
    // As if the wait for the session was over: Ash's own clock jumps once the forge is away.
    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + (isAway() ? 100 * 3_600_000 : 0));
    await expect(go(false)).rejects.toThrow("Failed to connect");
    vi.restoreAllMocks();
    back();
    expect(fired).toEqual(["1-build", "2-code-review"]);

    const record = await go(true);
    expect(record.outcome).toBe("pr-opened");
    expect(fired).toEqual(["1-build", "2-code-review", "3-correctness-review"]);
    expect(await git(origin, "show", "ash/5-add-a:a.txt")).toBe("a");
    expect(await git(origin, "for-each-ref", "refs/heads/claude")).toBe("");
    await rm(dir, { recursive: true, force: true });
  }, 60_000);

  it.each([
    ["as it waited", ["3-correctness-review"]],
    // Nobody can tell whether that session started, so its step is done again, apart from it.
    ["before it knew", ["1-code-review", "2-correctness-review"]],
  ])(
    "carries on after Ash was killed %s for a session",
    async (dies, after) => {
      const { dir, origin, git, fired, opened, state, go } = await project();
      state.dies = dies;
      void go(false);
      await vi.waitUntil(() => state.dead, { timeout: 30_000 });
      await new Promise((r) => setTimeout(r, 50));
      state.dead = false;
      state.dies = "never";
      expect(await git(origin, "for-each-ref", "refs/heads/claude")).not.toBe("");

      expect((await go(true)).outcome).toBe("pr-opened");
      expect(fired).toEqual(["1-build", "2-code-review", ...after]);
      expect(opened).toHaveLength(1);
      expect(await git(origin, "show", "ash/5-add-a:a.txt")).toBe("a");
      // With those of the run that was killed.
      expect(await git(origin, "for-each-ref", "refs/heads/claude")).toBe("");
      await rm(dir, { recursive: true, force: true });
    },
    60_000,
  );
});
