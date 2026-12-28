import { mkdtemp, readdir, readFile, symlink, writeFile, mkdir, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  cloudPrompt,
  fireRoutine,
  payloadText,
  ResultsBranch,
  ROUTINE_PROMPT,
  startCommand,
  waitForStep,
} from "../src/cloud/cloud.js";
import { parseConfig } from "../src/project/config.js";
import { CREDIT_FILTER } from "../src/run/credit.js";
import { exec, run } from "../src/util/exec.js";

const reply = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers });

describe("firing a routine", () => {
  it("sends the payload with the routine's token and reads the session it started", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchFn = ((url: string, init: RequestInit) => {
      calls.push({ url, init });
      return Promise.resolve(
        reply(200, {
          type: "routine_fire",
          claude_code_session_id: "session_1",
          claude_code_session_url: "https://claude.ai/code/session_1",
        }),
      );
    }) as unknown as typeof fetch;
    const fired = await fireRoutine("trig_01ABC", "sk-ant-oat01-x", "do it", { fetch: fetchFn });
    expect(fired).toEqual({
      sessionId: "session_1",
      sessionUrl: "https://claude.ai/code/session_1",
    });
    expect(calls[0]?.url).toBe("https://api.anthropic.com/v1/claude_code/routines/trig_01ABC/fire");
    expect(calls[0]?.init.headers).toMatchObject({
      authorization: "Bearer sk-ant-oat01-x",
      "anthropic-version": "2023-06-01",
    });
    expect(JSON.parse(calls[0]?.init.body as string)).toEqual({ text: "do it" });
  });

  it("waits and tries again only when the API says it is busy", async () => {
    const answers = [
      reply(
        429,
        { type: "error", error: { type: "rate_limit_error", message: "slow down" } },
        { "retry-after": "7" },
      ),
      reply(200, { claude_code_session_id: "s2", claude_code_session_url: "u2" }),
    ];
    const waits: number[] = [];
    const fetchFn = (() => Promise.resolve(answers.shift())) as unknown as typeof fetch;
    const fired = await fireRoutine("trig_1", "t", "x", {
      fetch: fetchFn,
      sleep: (ms) => {
        waits.push(ms);
        return Promise.resolve();
      },
    });
    expect(fired.sessionId).toBe("s2");
    expect(waits).toEqual([7000]);
  });

  it("never retries an error that may have started a session", async () => {
    let calls = 0;
    const fetchFn = (() => {
      calls += 1;
      return Promise.resolve(
        reply(503, { type: "error", error: { type: "overloaded_error", message: "busy" } }),
      );
    }) as unknown as typeof fetch;
    await expect(fireRoutine("trig_1", "t", "x", { fetch: fetchFn })).rejects.toThrow(/503: busy/);
    expect(calls).toBe(1);
    await expect(fireRoutine("not-a-trigger", "t", "x", { fetch: fetchFn })).rejects.toThrow(
      /trig_/,
    );
  });

  it("keeps the routine's prompt fixed and the payload to two commands", () => {
    expect(ROUTINE_PROMPT).toContain("<routine-fire-payload>");
    expect(ROUTINE_PROMPT).toContain("Never open, update or comment on a pull request");
    const text = payloadText("claude/ash-results/r1", "1-build");
    expect(text).toContain(startCommand("claude/ash-results/r1", "1-build"));
    expect(text).toContain("bash /ash/finish.sh");
    expect(text.length).toBeLessThan(1000);
  });

  it("tells every agent to leave the environment's settings alone, after its task", () => {
    const text = cloudPrompt("# Build this ticket\n");
    expect(text.startsWith("# Build this ticket\n\n## About this cloud session")).toBe(true);
    expect(text).toContain("Don't print, list or check environment variables");
    expect(text).toContain("don't try to get the same thing another way");
    expect(text).toContain("`/ash/out/stop.md`, starting with `Access:`");
  });

  it("reads the cloud settings from the config", () => {
    const c = parseConfig("sandbox: claude-cloud\ncloud:\n  routine: trig_01XYZ\n");
    expect(c.sandbox).toBe("claude-cloud");
    expect(c.cloud.routine).toBe("trig_01XYZ");
    expect(() => parseConfig("cloud:\n  routine: nope\n")).toThrow();
  });
});

describe("a cloud step, end to end with a local forge", () => {
  it("carries inputs to the session and its work, outputs and checks back", async () => {
    const root = await mkdtemp(join(tmpdir(), "ash-cloud-"));
    const git = (dir: string, ...args: string[]): Promise<string> =>
      run(exec, "git", ["-C", dir, ...args]);
    const forge = join(root, "forge.git");
    await run(exec, "git", ["init", "--quiet", "--bare", "--initial-branch", "main", forge]);

    // The project: a check that passes once DONE exists.
    const seed = join(root, "seed");
    await run(exec, "git", ["init", "--quiet", "--initial-branch", "main", seed]);
    await git(seed, "config", "user.name", "t");
    await git(seed, "config", "user.email", "t@t");
    await mkdir(join(seed, ".ash"));
    await writeFile(join(seed, ".ash", "check"), "#!/bin/sh\necho checking\ntest -f DONE\n");
    await chmod(join(seed, ".ash", "check"), 0o755);
    await writeFile(join(seed, ".ash", "cloud-start"), 'echo started > "$ASH_DIR/cloud-started"\n');
    await git(seed, "add", ".");
    await git(seed, "commit", "--quiet", "-m", "start");
    await git(seed, "remote", "add", "origin", forge);
    await git(seed, "push", "--quiet", "origin", "main", "main:claude/ash-work/r1");
    const base = await git(seed, "rev-parse", "HEAD");

    // Ash: the results branch and the step's inputs.
    const results = new ResultsBranch(exec, join(root, "results"), "claude/ash-results/r1");
    await results.create(forge);
    await results.addStep("1-build", {
      "prompt.md": "Create DONE.",
      "ticket.md": "# #1 Make it pass",
      "out/plan.md": "earlier output",
      branch: "claude/ash-work/r1",
      base,
      check: ".ash/check",
      check_minutes: "1",
      mutation: ".ash/mutate",
      mutation_minutes: "1",
      commit_name: "Ada O'Neil",
      commit_email: "ada@example.com",
      commit_filter: CREDIT_FILTER,
      builder: "",
      run_checks: "",
      baseline: "",
    });
    expect(await results.poll("1-build")).toBeUndefined();

    // The session: a fresh clone, the start command, the "agent", the finish command.
    const session = join(root, "session");
    await run(exec, "git", ["clone", "--quiet", forge, session]);
    await git(session, "config", "user.name", "s");
    await git(session, "config", "user.email", "s@s");
    const env = {
      ...process.env,
      ASH_DIR: join(root, "ash"),
      ASH_WORKSPACE: join(root, "workspace"),
    };
    const started = await exec("bash", ["-c", startCommand(results.branch, "1-build")], {
      cwd: session,
      env,
    });
    expect(started.stderr).toBe("");
    expect(started.stdout).toContain("Now follow /ash/in/prompt.md");
    expect(await readFile(join(root, "ash", "in", "prompt.md"), "utf8")).toBe("Create DONE.");
    expect(await readFile(join(root, "ash", "cloud-started"), "utf8")).toBe("started\n");
    expect(await readFile(join(root, "ash", "out", "plan.md"), "utf8")).toBe("earlier output");
    expect(await readFile(join(root, "workspace", ".ash", "check"), "utf8")).toContain(
      "test -f DONE",
    );
    await writeFile(join(session, "DONE"), "yes\n");
    await git(session, "add", "DONE");
    await git(
      session,
      "commit",
      "--quiet",
      "--message",
      "Make it pass\n\nCo-Authored-By: Bo <bo@example.com>\nCo-Authored-By: Claude <noreply@anthropic.com>\nClaude-Session: https://claude.ai/code/x",
    );
    await writeFile(join(root, "ash", "out", "summary.md"), "Made DONE.");
    const finished = await exec("bash", [join(root, "ash", "finish.sh")], { cwd: session, env });
    expect(finished.code).toBe(0);

    // Ash: the results arrive.
    const result = await waitForStep(results, "1-build", { timeoutMs: 0 });
    expect(result?.out.get("summary.md")).toBe("Made DONE.");
    const checks = new Map(result?.checks.map((c) => [c.label, c]));
    expect(checks.get("baseline")).toMatchObject({ code: 1, sha: base, timedOut: false });
    expect(checks.get("check")).toMatchObject({ code: 0, sha: result?.head });
    expect(checks.get("check")?.output).toContain("checking");
    expect(checks.has("mutation")).toBe(false);
    const pushed = await git(seed, "ls-remote", "origin", "refs/heads/claude/ash-work/r1");
    expect(pushed.split("\t")[0]).toBe(result?.head);
    expect(result?.head).not.toBe(base);

    await git(seed, "fetch", "--quiet", "origin", "claude/ash-work/r1");
    expect(await git(seed, "log", "-1", "--format=%an <%ae> %cn <%ce>", "FETCH_HEAD")).toBe(
      "Ada O'Neil <ada@example.com> Ada O'Neil <ada@example.com>",
    );
    expect(await git(seed, "log", "-1", "--format=%B", "FETCH_HEAD")).toBe(
      "Make it pass\n\nCo-Authored-By: Bo <bo@example.com>",
    );

    await results.remove();
    expect(await git(seed, "ls-remote", "origin", "refs/heads/claude/ash-results/r1")).toBe("");
  });
});

describe("a cloud session that leaves links", () => {
  it("can't have the next step's inputs written through one", async () => {
    const root = await mkdtemp(join(tmpdir(), "ash-cloud-links-"));
    const forge = join(root, "forge.git");
    await run(exec, "git", ["init", "--quiet", "--bare", "--initial-branch", "main", forge]);
    const results = new ResultsBranch(exec, join(root, "results"), "claude/ash-results/r1");
    await results.create(forge);
    await results.addStep("1-build", { "prompt.md": "Go." });

    const session = join(root, "session");
    const target = join(root, "target");
    await mkdir(target);
    await run(exec, "git", ["clone", "--quiet", "--branch", results.branch, forge, session]);
    await writeFile(join(session, "1-build", "done.json"), '{"head":""}');
    await symlink(target, join(session, "2-fix"));
    const git = ["-C", session, "-c", "user.name=s", "-c", "user.email=s@s"];
    await run(exec, "git", [...git, "add", "--all"]);
    await run(exec, "git", [...git, "commit", "--quiet", "--message", "Done"]);
    await run(exec, "git", [...git, "push", "--quiet", "origin", "HEAD"]);

    expect(await results.poll("1-build")).toBeDefined();
    await expect(results.addStep("2-fix", { "out/x": "text" })).rejects.toThrow(/won't write/);
    expect(await readdir(target)).toEqual([]);
  });
});
