import { describe, expect, it } from "vitest";
import { claudeCode } from "../src/agents/claude-code.js";
import { scriptAgent } from "../src/agents/script.js";
import { containerArgs } from "../src/docker/docker.js";
import { EXTRA_CA_FILE, hash, workerContainerfile } from "../src/docker/images.js";
import { branchName, names, runId, slug } from "../src/naming.js";
import { parseConfig } from "../src/project/config.js";
import { parseServices, workerEnvFromServices } from "../src/project/services.js";
import { fill, prBody, type RunRecord } from "../src/run/run.js";
import type { Review } from "../src/run/phase.js";

const ticket = { owner: "Steview", repo: "ash-sandbox", number: 30 };

describe("naming", () => {
  it("names everything from the ticket", () => {
    expect(runId(ticket)).toBe("steview-ash-sandbox-30");
    expect(names.network(ticket)).toBe("ash-steview-ash-sandbox-30");
    expect(names.worker(ticket)).toBe("ash-steview-ash-sandbox-30-worker");
    expect(names.service(ticket, "postgres")).toBe("ash-steview-ash-sandbox-30-postgres");
    expect(names.cacheVolume("ash-sandbox", "/usr/local/cargo/registry")).toBe(
      "ash-cache-ash-sandbox-usr-local-cargo-registry",
    );
  });

  it("makes a branch from the number and a short slug", () => {
    expect(branchName(ticket, "Store nutrition facts for each item")).toBe(
      "ash/30-store-nutrition-facts-for-each-item",
    );
    expect(branchName(ticket, "!!!")).toBe("ash/30");
  });

  it("cuts long slugs at a word", () => {
    const s = slug("Show nutrition facts per serving, rounded to one decimal place please");
    expect(s.length).toBeLessThanOrEqual(40);
    expect(s).toBe("show-nutrition-facts-per-serving-rounded");
  });
});

describe("config", () => {
  it("gives every default when the file is empty", () => {
    const c = parseConfig("");
    expect(c.base).toBe("main");
    expect(c.agent.provider).toBe("claude-code");
    expect(c.check).toBe(".ash/check");
    expect(c.image).toBe(".ash/Containerfile");
    expect(c.timeouts).toEqual({
      agent_minutes: 60,
      check_minutes: 20,
      mutation_minutes: 10,
      screenshot_minutes: 10,
    });
    expect(c.plan_review).toBe(true);
    expect(c.review.max_fix_rounds).toBe(2);
  });

  it("keeps defaults for what a project leaves out", () => {
    const c = parseConfig("agent:\n  model: opus\ncaches: [/usr/local/cargo/registry]\n");
    expect(c.agent).toMatchObject({ provider: "claude-code", model: "opus" });
    expect(c.caches).toEqual(["/usr/local/cargo/registry"]);
    expect(c.base).toBe("main");
  });

  it("rejects unknown settings, so typos are caught", () => {
    expect(() => parseConfig("chek: bin/check\n")).toThrow();
  });

  it("rejects relative cache paths", () => {
    expect(() => parseConfig("caches: [target]\n")).toThrow();
  });
});

describe("who commits are from", () => {
  it("takes a name and email, and refuses ones git can't use", () => {
    expect(parseConfig("").commits).toEqual({ credit_agent: true });
    const commits = { name: "Ada O'Neil", email: "1+ada@users.noreply.github.com" };
    expect(parseConfig(`commits: ${JSON.stringify(commits)}`).commits).toMatchObject(commits);
    for (const bad of [{ name: "Ada <x>" }, { name: " " }, { name: "a\nb" }, { email: "ada" }]) {
      expect(() => parseConfig(`commits: ${JSON.stringify(bad)}`)).toThrow();
    }
  });
});

describe("services", () => {
  const yaml = `postgres:
  image: postgres:16
  env: { POSTGRES_PASSWORD: pw }
  ready: pg_isready
  worker_env:
    DATABASE_URL: postgres://u:pw@postgres/db
redis:
  image: redis:7
  worker_env: { REDIS_URL: "redis://redis" }
`;

  it("reads each service with its name", () => {
    const s = parseServices(yaml);
    expect(s.map((x) => x.name)).toEqual(["postgres", "redis"]);
    expect(s[0]?.ready).toBe("pg_isready");
  });

  it("collects the worker's environment", () => {
    expect(workerEnvFromServices(parseServices(yaml))).toEqual({
      DATABASE_URL: "postgres://u:pw@postgres/db",
      REDIS_URL: "redis://redis",
    });
  });

  it("refuses two services setting the same variable", () => {
    const clash =
      "a:\n  image: x\n  worker_env: { URL: a }\nb:\n  image: y\n  worker_env: { URL: b }\n";
    expect(() => workerEnvFromServices(parseServices(clash))).toThrow(/URL/);
  });

  it("treats a missing file as no services", () => {
    expect(parseServices("")).toEqual([]);
  });
});

describe("containerArgs", () => {
  it("builds docker run arguments, passing secrets by name only", () => {
    const args = containerArgs({
      name: "w",
      image: "img",
      network: "net",
      env: { A: "1" },
      secretEnv: ["CLAUDE_CODE_OAUTH_TOKEN"],
      mounts: [
        { source: "/host/in", target: "/ash/in", readOnly: true },
        { source: "cache", target: "/c", volume: true },
      ],
      command: ["sh", "-c", "true"],
    });
    expect(args).toEqual([
      "--name",
      "w",
      "--network",
      "net",
      "--env",
      "A=1",
      "--env",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "--mount",
      "type=bind,source=/host/in,target=/ash/in,readonly",
      "--mount",
      "type=volume,source=cache,target=/c",
      "img",
      "sh",
      "-c",
      "true",
    ]);
  });
});

describe("worker image", () => {
  it("layers the agent and Ash on the stack, ending as the non-root user", () => {
    const text = workerContainerfile("stack:1", claudeCode("2.1.353"));
    expect(text.startsWith("FROM stack:1\n")).toBe(true);
    expect(text).toContain("@anthropic-ai/claude-code@2.1.353");
    expect(text.trimEnd().endsWith("USER ash")).toBe(true);
    expect(text).not.toContain(EXTRA_CA_FILE);
  });

  it("trusts an extra certificate only when asked", () => {
    expect(workerContainerfile("s", scriptAgent("true"), { extraCa: true })).toContain(
      `COPY ${EXTRA_CA_FILE}`,
    );
  });

  it("hashes stably and separates its parts", () => {
    expect(hash("a", "b")).toBe(hash("a", "b"));
    expect(hash("ab", "")).not.toBe(hash("a", "b"));
  });
});

describe("claude code agent", () => {
  const agent = claudeCode("2.1.353");

  it("runs headless with the prompt file and an optional model", () => {
    const cmd = agent.command({ promptPath: "/ash/in/prompt.md", model: "sonnet" });
    expect(cmd.slice(0, 2)).toEqual(["claude", "--print"]);
    expect(cmd).toContain("--dangerously-skip-permissions");
    expect(cmd).toEqual(expect.arrayContaining(["--model", "sonnet"]));
    expect(cmd.at(-1)).toContain("/ash/in/prompt.md");
    expect(agent.command({ promptPath: "/p" })).not.toContain("--model");
  });

  it("prefers the subscription token, then an API key", () => {
    expect(agent.credentials({ CLAUDE_CODE_OAUTH_TOKEN: "t", ANTHROPIC_API_KEY: "k" })).toEqual({
      CLAUDE_CODE_OAUTH_TOKEN: "t",
    });
    expect(agent.credentials({ ANTHROPIC_API_KEY: "k" })).toEqual({ ANTHROPIC_API_KEY: "k" });
    expect(() => agent.credentials({})).toThrow(/setup-token/);
  });
});

describe("prompt and pull request text", () => {
  it("fills placeholders and refuses unknown ones", () => {
    expect(fill("on {{branch}} from {{base}}", { branch: "b", base: "main" })).toBe(
      "on b from main",
    );
    expect(() => fill("{{nope}}", {})).toThrow(/nope/);
  });

  it("ships prompts whose placeholders are all filled by a run", async () => {
    const { readFile } = await import("node:fs/promises");
    const values = {
      branch: "b",
      base: "m",
      base_sha: "abc",
      check: "c",
      plan_note: "",
      plan_word: "",
      feedback_note: "",
      mutation_note: "",
      output: "review-code_review.md",
      pr: "https://x/pull/1",
      conflict_note: "",
      answers_note: "",
      rules_note: "",
      rules_section: "",
      environment_note: "x",
      screens_note: "",
      secrets_note: "",
      missing: "no evidence",
      ending: "merged",
    };
    for (const name of [
      "plan",
      "build",
      "fix",
      "review-code",
      "review-correctness",
      "review-evidence",
      "respond",
      "learn",
    ]) {
      const text = await readFile(new URL(`../prompts/${name}.md`, import.meta.url), "utf8");
      expect(() => fill(text, values), name).not.toThrow();
    }
  });

  const record: RunRecord = {
    ticket: "o/r#30",
    phase: "build",
    branch: "ash/30-x",
    base: "8e0915b82d13",
    startedAt: "",
    endedAt: "",
    agents: [
      { role: "build", provider: "claude-code", model: "opus", exit: 0, seconds: 1 },
      { role: "code_review", provider: "claude-code", model: "sonnet", exit: 0, seconds: 1 },
    ],
    gate: { baseline: true, check: true, mutation: "clean" },
    reviews: [],
    fixRounds: 0,
    commits: 1,
    outcome: "pr-opened",
    stop: null,
    pullRequest: null,
    comment: null,
    error: null,
    folder: "",
  };
  const approve: Review = { role: "code_review", verdict: "approve", text: "" };
  const changes: Review = { role: "correctness_review", verdict: "changes", text: "Misses AC 2" };
  const base = {
    ticket,
    summary: "Did it",
    record,
    check: ".ash/check",
    checkTail: "",
    mutationTail: "",
    planUrl: "https://example.test/plan",
    reviews: [approve],
  };

  it("closes the ticket and shows the gate", () => {
    const body = prBody(base);
    expect(body.startsWith("Closes #30\n")).toBe(true);
    expect(body).toContain("quality gate was met");
    expect(body).toContain("[approved plan](https://example.test/plan)");
    expect(body).toContain("| `.ash/check` on this branch | passed |");
    expect(body).toContain("| Code quality review | approved, with evidence |");
    expect(body).toContain(
      "builder: claude-code (opus); code quality review: claude-code (sonnet)",
    );
    expect(body).toContain("1 commit.");
  });

  it("flags an approval that came without evidence", () => {
    const body = prBody({ ...base, reviews: [{ ...approve, evidence: false }] });
    expect(body).toContain("| Code quality review | approved, **but without evidence**");
  });

  it("says plainly when the change is unverified", () => {
    const body = prBody({
      ...base,
      record: {
        ...record,
        gate: {
          baseline: false,
          check: false,
          mutation: "skipped",
          unverified: "the check already fails on the base, before any change",
        },
      },
    });
    expect(body).toContain(
      "**Unverified: Ash couldn't verify this change, because the check already fails on the base",
    );
    expect(body).not.toContain("quality gate was met");
  });

  it("says why mutation testing has no result", () => {
    const row = (mutation: RunRecord["gate"]["mutation"]): string | undefined =>
      prBody({ ...base, record: { ...record, gate: { ...record.gate, mutation } } })
        .split("\n")
        .find((l) => l.startsWith("| Mutation testing"));
    expect(row("check-failed")).toContain("skipped, because the check failed");
    expect(row("not-set-up")).toContain("not set up for this project");
    expect(row("skipped")).toContain("did not run");
  });

  it("explains why a draft needs a person", () => {
    const body = prBody({
      ...base,
      summary: "",
      planUrl: undefined,
      record: {
        ...record,
        gate: { baseline: true, check: false, mutation: "skipped" },
        commits: 2,
      },
      checkTail: "test x ... FAILED",
      reviews: [approve, changes],
    });
    expect(body).toContain("not met, so this is a draft");
    expect(body).toContain("Built without a reviewed plan");
    expect(body).toContain("| `.ash/check` on this branch | **failed** |");
    expect(body).toContain("test x ... FAILED");
    expect(body).toContain("Misses AC 2");
    expect(body).toContain("did not write a summary");
    expect(body).toContain("2 commits");
  });
});

describe("container timeouts", () => {
  it("removes the container itself when a run goes over its time", async () => {
    const { Docker } = await import("../src/docker/docker.js");
    const calls: string[][] = [];
    let finish: (() => void) | undefined;
    const fake = (cmd: string, args: readonly string[]) => {
      calls.push([cmd, ...args]);
      if (args[0] === "run") {
        return new Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }>(
          (resolve) => {
            finish = () => {
              resolve({ code: 137, stdout: "", stderr: "", timedOut: false });
            };
          },
        );
      }
      if (args[0] === "rm") finish?.();
      return Promise.resolve({ code: 0, stdout: "", stderr: "", timedOut: false });
    };
    const docker = new Docker(fake);
    const r = await docker.run({ name: "slow", image: "img" }, { timeoutMs: 10 });
    expect(r.timedOut).toBe(true);
    expect(calls.some((c) => c.join(" ") === "docker rm --force --volumes slow")).toBe(true);
  });
});

describe("container runtimes", () => {
  it("lets services run as their image's own users under rootless Podman", async () => {
    const { runtimeFor, Docker } = await import("../src/docker/docker.js");
    const calls: string[][] = [];
    const podman = new Docker(
      async (cmd, args) => {
        await Promise.resolve();
        calls.push([cmd, ...args]);
        return { code: 0, stdout: "", stderr: "", timedOut: false };
      },
      runtimeFor("podman", true),
    );
    await podman.start({ name: "db", image: "postgres:17", imageUsers: true });
    await podman.start({ name: "worker", image: "w" });
    expect(calls[0]).not.toContain("--userns=keep-id");
    expect(calls[1]).toContain("--userns=keep-id");
    await podman.prepareVolume("cache", "w", "501:20");
    expect(calls[2]).toContain("--userns=keep-id");
  });

  it("drives Podman like Docker, keeping the host user's id when rootless", async () => {
    const { runtimeFor, Docker } = await import("../src/docker/docker.js");
    expect(runtimeFor("docker")).toMatchObject({
      bin: "docker",
      outboundNetwork: "bridge",
      ownOutboundNetwork: false,
      runArgs: [],
    });
    expect(runtimeFor("podman", true)).toMatchObject({
      bin: "podman",
      outboundNetwork: "podman",
      ownOutboundNetwork: true,
      runArgs: ["--userns=keep-id"],
    });
    expect(runtimeFor("podman", false).runArgs).toEqual([]);
    const calls: string[][] = [];
    const podman = new Docker(
      async (cmd, args) => {
        await Promise.resolve();
        calls.push([cmd, ...args]);
        return { code: 0, stdout: "", stderr: "", timedOut: false };
      },
      runtimeFor("podman", true),
    );
    await podman.start({ name: "n", image: "i" });
    expect(calls[0]?.slice(0, 6)).toEqual([
      "podman",
      "run",
      "--detach",
      "--label",
      "ash=run",
      "--userns=keep-id",
    ]);
  });
});
