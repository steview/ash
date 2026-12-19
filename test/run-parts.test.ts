import { describe, expect, it } from "vitest";
import { claudeCode } from "../src/agents/claude-code.js";
import { scriptAgent } from "../src/agents/script.js";
import { containerArgs } from "../src/docker/docker.js";
import { EXTRA_CA_FILE, hash, workerContainerfile } from "../src/docker/images.js";
import { branchName, names, runId, slug } from "../src/naming.js";
import { parseConfig } from "../src/project/config.js";
import { parseServices, workerEnvFromServices } from "../src/project/services.js";
import { fill, prBody, type RunRecord } from "../src/run/run.js";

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
    expect(c.timeouts).toEqual({ agent_minutes: 60, check_minutes: 20 });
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

  it("ships a prompt whose placeholders are all filled by a run", async () => {
    const { readFile } = await import("node:fs/promises");
    const text = await readFile(new URL("../prompts/work-ticket.md", import.meta.url), "utf8");
    expect(() => fill(text, { branch: "b", base: "m", check: "c" })).not.toThrow();
  });

  const record: RunRecord = {
    ticket: "o/r#30",
    branch: "ash/30-x",
    base: "8e0915b82d13",
    agent: "claude-code",
    model: "opus",
    startedAt: "",
    endedAt: "",
    agentExit: 0,
    checkPassed: true,
    commits: 1,
    outcome: "pr-opened",
    pullRequest: null,
    error: null,
    folder: "",
  };

  it("closes the ticket and says how it was checked", () => {
    const body = prBody({ ticket, summary: "Did it", record, checkTail: "", check: ".ash/check" });
    expect(body.startsWith("Closes #30\n")).toBe(true);
    expect(body).toContain("`.ash/check` passed.");
    expect(body).toContain("claude-code (opus) from `8e0915b`, 1 commit.");
  });

  it("explains a failed check with its last lines", () => {
    const body = prBody({
      ticket,
      summary: "",
      record: { ...record, checkPassed: false, commits: 2 },
      checkTail: "test x ... FAILED",
      check: ".ash/check",
    });
    expect(body).toContain("**`.ash/check` failed**");
    expect(body).toContain("test x ... FAILED");
    expect(body).toContain("did not write a summary");
    expect(body).toContain("2 commits");
  });
});
