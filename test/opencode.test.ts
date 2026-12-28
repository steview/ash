import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { endpointHost, fromContainer } from "../src/agents/endpoint.js";
import { agentFor } from "../src/agents/index.js";
import { formatOpenCodeLine } from "../src/agents/opencode-stream.js";
import { mayKeepCode, openCode } from "../src/agents/opencode.js";
import { workerContainerfile } from "../src/docker/images.js";
import { agentSettings, parseConfig } from "../src/project/config.js";
import { doctor } from "../src/project/doctor.js";

const MODEL = "opencode/deepseek-v4.1-flash-free";

describe("opencode agent", () => {
  const agent = openCode("2.6.7", MODEL);

  it("runs headless on a private server with the prompt file and model", () => {
    const cmd = agent.command({ promptPath: "/ash/in/prompt.md", model: MODEL });
    expect(cmd.slice(0, 2)).toEqual(["opencode", "run"]);
    expect(cmd).toEqual(expect.arrayContaining(["--standalone", "--auto", "--model", MODEL]));
    expect(cmd.at(-1)).toContain("/ash/in/prompt.md");
    expect(cmd).not.toContain("--session");
  });

  it("titles the session itself, so no second model is sent the prompt", () => {
    expect(agent.command({ promptPath: "/p" })).toContain("--title");
  });

  it("turns off helper agents, which could pick another model", () => {
    expect(JSON.parse(agent.quietEnv.OPENCODE_CONFIG_CONTENT ?? "")).toEqual({
      permissions: [{ action: "subagent", resource: "*", effect: "deny" }],
    });
  });

  it("starts and resumes a session by the same id, in OpenCode's form", () => {
    const id = "3f2b1c1e-8a5d-4d7e-9b1a-0c9d8e7f6a5b";
    const start = agent.command({ promptPath: "/p", session: { id, resume: false } });
    const resume = agent.command({ promptPath: "/p", session: { id, resume: true } });
    expect(start).toEqual(
      expect.arrayContaining(["--session", "ses_3f2b1c1e8a5d4d7e9b1a0c9d8e7f6a5b"]),
    );
    expect(resume).toEqual(start);
  });

  it("needs no key, and passes one on only if it is set", () => {
    expect(agent.credentials({ ANTHROPIC_API_KEY: "other" })).toEqual({});
    expect(agent.credentials({ OPENCODE_API_KEY: "k" })).toEqual({ OPENCODE_API_KEY: "k" });
  });

  it("refuses to run without a model on OpenCode's gateway", () => {
    expect(() => openCode("2.6.7", undefined)).toThrow(/needs a model/);
    expect(() => openCode("2.6.7", "opus")).toThrow(/gateway/);
  });

  it("installs OpenCode 2 in the worker image", () => {
    expect(workerContainerfile("stack:1", agent)).toContain("@opencode/cli@2.6.7");
  });

  it("knows which free models may keep code", () => {
    expect(mayKeepCode(MODEL)).toBe(false);
    expect(mayKeepCode("opencode/big-pickle")).toBe(true);
    expect(mayKeepCode("opencode/iceman-free")).toBe(true);
    expect(mayKeepCode("opencode/claude-sonnet-5-5")).toBe(false);
  });
});

describe("a model server of the project's own", () => {
  const text =
    "agent: { provider: opencode, model: 'qwen3:4b', endpoint: { url: 'http://localhost:11434/v1' } }\n";
  const agent = agentFor(agentSettings(parseConfig(text), "build"));

  it("reaches this machine's server by the name containers use", () => {
    expect(fromContainer("http://localhost:11434/v1/")).toBe(
      "http://host.docker.internal:11434/v1",
    );
    expect(fromContainer("http://127.0.0.1:1234/v1")).toBe("http://host.docker.internal:1234/v1");
    expect(fromContainer("http://[::1]:1234/v1")).toBe("http://host.docker.internal:1234/v1");
    expect(fromContainer("https://llm.example/v1")).toBe("https://llm.example/v1");
    expect(endpointHost("https://llm.example/v1")).toBe("llm.example:443");
    expect(endpointHost("http://gpu.lan/v1")).toBe("gpu.lan:80");
  });

  it("opens only that server's port, and nothing at OpenCode", () => {
    expect(agent.hosts).toEqual(["host.docker.internal:11434"]);
    expect(agent.quietEnv.OPENCODE_DISABLE_MODELS_FETCH).toBe("1");
  });

  it("tells OpenCode about the server and its model", () => {
    expect(agent.command({ promptPath: "/p", model: "qwen3:4b" })).toContain("endpoint/qwen3:4b");
    expect(JSON.parse(agent.quietEnv.OPENCODE_CONFIG_CONTENT ?? "")).toMatchObject({
      permissions: [{ action: "subagent", effect: "deny" }],
      providers: {
        endpoint: {
          settings: { baseURL: "http://host.docker.internal:11434/v1" },
          models: { "qwen3:4b": { limit: { context: 32768, output: 8192 } } },
        },
      },
    });
  });

  it("passes on the server's key and not the gateway's", () => {
    expect(agent.credentials({ OPENCODE_API_KEY: "a", ASH_ENDPOINT_API_KEY: "b" })).toEqual({
      ASH_ENDPOINT_API_KEY: "b",
    });
    expect(agent.credentials({ OPENCODE_API_KEY: "a" })).toEqual({});
  });

  it("can be set for one role, and refuses an address that holds a secret", () => {
    const c = parseConfig(
      "roles:\n  build: { provider: opencode, model: m, endpoint: { url: 'http://localhost:1/v1' } }\n",
    );
    expect(agentSettings(c, "build").endpoint?.url).toBe("http://localhost:1/v1");
    expect(agentSettings(c, "plan").endpoint).toBeUndefined();
    for (const url of ["http://me:pw@host/v1", "ftp://host", "host:1", "http://host/v1?key=x"])
      expect(() => parseConfig(text.replace("http://localhost:11434/v1", url))).toThrow(/address/);
  });

  it("is checked by ash doctor", async () => {
    const server = createServer((req, res) => {
      res.statusCode = req.headers.authorization === "Bearer k" ? 200 : 401;
      res.end(JSON.stringify({ data: [{ id: "qwen3:4b" }] }));
    }).listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/v1`;
    const check = async (model: string, env: NodeJS.ProcessEnv): Promise<string> => {
      const dir = await mkdtemp(join(tmpdir(), "ash-endpoint-"));
      await mkdir(join(dir, ".ash"));
      await writeFile(
        join(dir, ".ash", "config.yml"),
        `agent: { provider: opencode, model: '${model}', endpoint: { url: '${url}' } }\n`,
      );
      const { findings } = await doctor({
        exec: async () => Promise.resolve({ code: 0, stdout: "", stderr: "", timedOut: false }),
        env,
        nodeVersion: "24.0.0",
        dir,
      });
      return findings
        .flatMap((f) => (f.what.includes(url) ? [`${f.status}: ${f.what}`] : []))
        .join("\n");
    };
    expect(await check("qwen3:4b", { ASH_ENDPOINT_API_KEY: "k" })).toBe(
      `ok: ${url} offers qwen3:4b`,
    );
    expect(await check("other", { ASH_ENDPOINT_API_KEY: "k" })).toContain("warn");
    expect(await check("qwen3:4b", {})).toContain("without a key");
    server.close();
    expect(await check("qwen3:4b", {})).toContain("fail: No model server answered");
  });
});

describe("opencode settings", () => {
  it("uses the version Ash is tested with unless the project names one", () => {
    const text = `agent: { provider: opencode, model: ${MODEL} }\n`;
    expect(parseConfig(text).agent).toMatchObject({ provider: "opencode", version: "2.6.7" });
    expect(parseConfig(text.replace(" }", ", version: 2.6.0 }")).agent.version).toBe("2.6.0");
    expect(agentFor(agentSettings(parseConfig(text), "code_review")).name).toBe("opencode");
  });

  it("gives a role with another provider none of the shared agent's model or version", () => {
    const c = parseConfig(
      `agent: { model: opus, version: 2.1.0 }\nroles:\n  build: { provider: opencode, model: ${MODEL} }\n  plan: { provider: opencode }\n`,
    );
    expect(agentSettings(c, "build")).toEqual({
      provider: "opencode",
      model: MODEL,
      version: "2.6.7",
    });
    expect(agentSettings(c, "plan").model).toBeUndefined();
    expect(agentSettings(c, "code_review")).toMatchObject({ model: "opus", version: "2.1.0" });
  });

  it("is checked by ash doctor", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ash-opencode-"));
    await mkdir(join(dir, ".ash"));
    await writeFile(
      join(dir, ".ash", "config.yml"),
      "agent: { provider: opencode }\nroles:\n  build: { model: opencode/iceman-free }\n",
    );
    const { findings } = await doctor({
      exec: async () => Promise.resolve({ code: 0, stdout: "", stderr: "", timedOut: false }),
      env: {},
      nodeVersion: "24.0.0",
      dir,
    });
    const what = (s: string): string =>
      findings.flatMap((f) => (f.status === s ? [f.what] : [])).join("\n");
    expect(what("ok")).toContain("only its free models work");
    expect(what("fail")).toContain("OpenCode needs a model");
    expect(what("warn")).toContain("opencode/iceman-free");
    expect(what("fail")).not.toContain("Claude Code credentials");
  });
});

describe("opencode output", () => {
  const show = (event: object): string | undefined => formatOpenCodeLine(JSON.stringify(event));

  // Shapes taken from OpenCode 2.6.7's own output.
  it("turns events into short readable lines", () => {
    expect(show({ type: "step_start", part: { type: "step-start" } })).toBeUndefined();
    expect(show({ type: "text", part: { text: "Looking at\nthe schema." } })).toBe(
      "Looking at the schema.",
    );
    expect(
      show({
        type: "tool_use",
        part: { tool: "shell", state: { status: "completed", input: { command: "make test" } } },
      }),
    ).toBe("→ $ make test");
    expect(
      show({
        type: "tool_use",
        part: { tool: "read", state: { status: "error", input: { path: "a.ts" }, error: "gone" } },
      }),
    ).toBe("→ read a.ts (failed: gone)");
    expect(show({ type: "step_finish", part: { reason: "tool-calls" } })).toBeUndefined();
    expect(show({ type: "step_finish", part: { reason: "stop" } })).toBe("finished (stop)");
  });

  it("finds the error that stopped it, so a usage limit isn't mistaken for a question", () => {
    const limit = { type: "error", error: { message: "Free usage limit reached." } };
    const text = { type: "text", part: { text: "error: not one" } };
    const failure = (output: string) => openCode("2.6.7", MODEL).failure?.(output);
    expect(failure([text, limit].map((e) => JSON.stringify(e)).join("\n"))).toBe(
      "Free usage limit reached.",
    );
    expect(failure(JSON.stringify(text))).toBeUndefined();
  });

  it("shows retries, errors and anything that isn't an event", () => {
    expect(show({ type: "retry", attempt: 2, error: { message: "Free usage exceeded" } })).toBe(
      "retrying (attempt 2): Free usage exceeded",
    );
    expect(show({ type: "error", error: { message: "Model unavailable" } })).toBe(
      "error: Model unavailable",
    );
    expect(formatOpenCodeLine("plain text")).toBe("plain text");
    expect(formatOpenCodeLine("  ")).toBeUndefined();
  });
});
