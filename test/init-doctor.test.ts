import { chmod, mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GitHubError, type GitHub } from "../src/github/client.js";
import { LABEL_DEFINITIONS } from "../src/github/issues.js";
import { doctor, renderDoctor } from "../src/project/doctor.js";
import { defaultCheck, detectStacks, initProject } from "../src/project/init.js";
import type { Exec } from "../src/util/exec.js";

const temp = (): Promise<string> => mkdtemp(join(tmpdir(), "ash-init-"));

describe("ash init", () => {
  it("recognises stacks by their root files, in a fixed order", () => {
    expect(detectStacks(new Set(["go.mod"])).map((s) => s.name)).toEqual(["Go"]);
    expect(detectStacks(new Set(["Cargo.toml", "package.json"])).map((s) => s.name)).toEqual([
      "Node",
      "Rust",
    ]);
    expect(detectStacks(new Set(["README.md"]))).toEqual([]);
  });

  it("writes an executable check that suits the package manager, and keeps existing files", async () => {
    const dir = await temp();
    const files = new Map([
      ["package.json", ""],
      ["pnpm-lock.yaml", ""],
    ]);
    const first = await initProject(dir, files);
    expect(first).toMatchObject({
      stack: "Node",
      written: [".ash/Containerfile", ".ash/check", ".ash/config.yml"],
    });
    const check = join(dir, ".ash", "check");
    expect(await readFile(check, "utf8")).toContain("pnpm test");
    expect((await stat(check)).mode & 0o111).not.toBe(0);
    await writeFile(check, "#!/bin/sh\nmake test\n");
    const second = await initProject(dir, files);
    expect(second.written).toEqual([]);
    expect(second.kept).toContain(".ash/check");
    expect(await readFile(check, "utf8")).toContain("make test");
  });

  const checkOf = (files: Record<string, string>): string => {
    const at = new Map(Object.entries(files));
    const stack = detectStacks(at)[0];
    return stack ? defaultCheck(stack, at) : "";
  };
  const scripts = (...names: string[]): string =>
    JSON.stringify({ scripts: Object.fromEntries(names.map((n) => [n, "x"])) });

  it("checks a Node project with the scripts it has", () => {
    const lock = { "pnpm-lock.yaml": "" };
    expect(checkOf({ ...lock, "package.json": scripts("dev", "test", "build", "lint") })).toBe(
      "pnpm install --frozen-lockfile && pnpm run lint && pnpm run build && pnpm test",
    );
    expect(checkOf({ "package-lock.json": "", "package.json": scripts("check", "test") })).toBe(
      "npm ci && npm run check",
    );
    expect(checkOf({ "package.json": "{" })).toBe("npm install --no-package-lock && npm test");
  });

  it("tests a workspace's packages when nothing at its root does", () => {
    const none = { test: 'echo "Error: no test specified" && exit 1' };
    expect(
      checkOf({
        "package-lock.json": "",
        "package.json": JSON.stringify({ scripts: none, workspaces: ["packages/*"] }),
      }),
    ).toBe("npm ci && npm test --workspaces --if-present");
    expect(checkOf({ "pnpm-lock.yaml": "", "pnpm-workspace.yaml": "", "package.json": "{}" })).toBe(
      "pnpm install --frozen-lockfile && pnpm --recursive test",
    );
  });

  it("installs what a Python project's tests need", () => {
    const pip = (what: string): string =>
      `python -m pip install --quiet --user ${what} && python -m pytest`;
    expect(checkOf({ "pyproject.toml": "", "uv.lock": "" })).toBe(
      "uv sync --locked && uv run --locked pytest",
    );
    expect(checkOf({ "pyproject.toml": '[dependency-groups]\ndev = ["pytest"]\n' })).toBe(
      pip("-e . --group dev"),
    );
    expect(
      checkOf({
        "pyproject.toml":
          '[project]\ndev = 1\n[project.optional-dependencies]\ntest = [\n  "pytest",\n]\n',
      }),
    ).toBe(pip('-e ".[test]"'));
    expect(checkOf({ "requirements.txt": "", "requirements-dev.txt": "" })).toBe(
      pip("-r requirements.txt -r requirements-dev.txt"),
    );
  });

  it("starts from the version a project names", () => {
    const image = (files: Record<string, string>): string => {
      const at = new Map(Object.entries(files));
      return detectStacks(at)[0]?.containerfile(at) ?? "";
    };
    expect(image({ "package.json": "" })).toContain("node:22-bookworm-slim\nRUN corepack enable");
    expect(image({ "package.json": "", ".nvmrc": "v26.1.0\n" })).toContain(
      "node:26-bookworm-slim\nRUN npm install --global corepack && corepack enable",
    );
    expect(image({ "package.json": "", ".nvmrc": "lts/*" })).toContain("node:22-");
    expect(image({ "pyproject.toml": "", ".python-version": "3.12.4\n" })).toContain(
      "python:3.12-slim",
    );
  });

  it("leaves a placeholder check that fails when it can't tell the stack", async () => {
    const dir = await temp();
    expect((await initProject(dir, new Map())).stack).toBe("unknown");
    expect(await readFile(join(dir, ".ash", "check"), "utf8")).toContain("exit 1");
  });
});

describe("ash doctor", () => {
  const exec =
    (docker: boolean): Exec =>
    async (cmd) => {
      await Promise.resolve();
      if (cmd === "git")
        return { code: 0, stdout: "git version 2.47.0\n", stderr: "", timedOut: false };
      return docker
        ? { code: 0, stdout: "28.0.1\n", stderr: "", timedOut: false }
        : { code: 1, stdout: "", stderr: "Cannot connect", timedOut: false };
    };
  const gh = (labels: string[], push = true) =>
    ({
      get: async (path: string) => {
        await Promise.resolve();
        return path === "/user"
          ? { login: "someone" }
          : { permissions: { push }, has_issues: true };
      },
      list: async () => {
        await Promise.resolve();
        return labels.map((name) => ({ name }));
      },
    }) as unknown as GitHub;
  const allLabels = LABEL_DEFINITIONS.map((l) => l.name);
  const repo = { owner: "o", name: "r" };

  async function project(): Promise<string> {
    const dir = await temp();
    await initProject(dir, new Map([["go.mod", ""]]));
    return dir;
  }

  it("passes a ready machine and project, and prints every setting", async () => {
    const report = await doctor({
      exec: exec(true),
      env: { CLAUDE_CODE_OAUTH_TOKEN: "sk-secret-value" },
      nodeVersion: "22.13.0",
      dir: await project(),
      gh: gh(allLabels),
      repo,
    });
    expect(report.findings.filter((f) => f.status !== "ok")).toEqual([]);
    const text = renderDoctor(report);
    expect(text).toContain("✓ Docker 28.0.1 is running");
    expect(text).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(text).not.toContain("sk-secret-value");
    expect(text).toContain("max_fix_rounds: 2");
  });

  it("only warns when it can't read the project's CI, and not at all when that is off", async () => {
    const dir = await project();
    const findings = async () => {
      const api = gh(allLabels);
      const get = api.get.bind(api);
      api.get = <T>(path: string): Promise<T> =>
        path.includes("/actions/")
          ? Promise.reject(new GitHubError(403, "GET", path, "no"))
          : get<T>(path);
      const input = { exec: exec(true), env: {}, nodeVersion: "22.13.0", dir, gh: api, repo };
      return (await doctor(input)).findings.filter((f) => /CI|logs/.test(f.what));
    };
    expect(await findings()).toMatchObject([
      { status: "warn", what: expect.stringContaining("but not their logs") as string },
    ]);
    await writeFile(join(dir, ".ash", "config.yml"), "ci: false\n");
    expect(await findings()).toEqual([]);
  });

  it("names the variable this project's routine token goes in, and never its value", async () => {
    const dir = await temp();
    await mkdir(join(dir, ".ash"));
    await writeFile(
      join(dir, ".ash", "config.yml"),
      "sandbox: claude-cloud\ncloud: { routine: trig_1, token_env: ASH_ROUTINE_TOKEN_API }\n",
    );
    const check = (env: NodeJS.ProcessEnv) =>
      doctor({ exec: exec(true), env, nodeVersion: "22.13.0", dir });
    const missing = await check({ ASH_ROUTINE_TOKEN: "other-value" });
    const finding = missing.findings.find((f) => f.what.includes("ASH_ROUTINE_TOKEN"));
    expect(finding).toMatchObject({ status: "fail", what: "ASH_ROUTINE_TOKEN_API isn't set" });
    expect(finding?.fix).toContain("export it as ASH_ROUTINE_TOKEN_API");
    const ready = await check({ ASH_ROUTINE_TOKEN: "other-value", ASH_ROUTINE_TOKEN_API: "mine" });
    expect(ready.findings).toContainEqual({ status: "ok", what: "ASH_ROUTINE_TOKEN_API is set" });
    for (const r of [missing, ready]) expect(renderDoctor(r)).not.toMatch(/other-value|mine/);
  });

  it("shows who commits will be from", async () => {
    const dir = await temp();
    await mkdir(join(dir, ".ash"));
    await writeFile(join(dir, ".ash", "config.yml"), "commits: { email: ada@example.com }\n");
    const commits = async (env: NodeJS.ProcessEnv) =>
      (await doctor({ exec: machine, env, nodeVersion: "22.13.0", dir })).findings.filter((f) =>
        /commit/i.test(f.what),
      );
    const machine: Exec = async (cmd, args) => {
      await Promise.resolve();
      const global = { "user.name": "Mac\n", "user.email": "mac@work.example\n" };
      const stdout = args[0] === "config" ? global[args[2] as keyof typeof global] : "1.0\n";
      return { code: 0, stdout, stderr: "", timedOut: false };
    };
    expect(await commits({})).toEqual([
      {
        status: "ok",
        what: "Commits are from Mac <ada@example.com>, partly or wholly from git's global settings",
      },
    ]);
    expect(await commits({ ASH_COMMIT_NAME: "Bo", ASH_COMMIT_EMAIL: "bo@example.com" })).toEqual([
      { status: "ok", what: "Commits are from Bo <bo@example.com>" },
    ]);
    expect(
      await commits({
        ASH_COMMIT_NAME: "Bo",
        ASH_COMMIT_EMAIL: "bo@example.com",
        ASH_COMMIT_CREDIT_AGENT: "false",
      }),
    ).toMatchObject([
      { what: "Commits are from Bo <bo@example.com>, with no credit to the agent" },
    ]);
    expect(await commits({ ASH_COMMIT_CREDIT_AGENT: "no" })).toMatchObject([
      { status: "fail", what: "ASH_COMMIT_CREDIT_AGENT must be true or false" },
    ]);
    expect(await commits({ ASH_COMMIT_EMAIL: "nope" })).toMatchObject([
      { status: "fail", what: "ASH_COMMIT_EMAIL isn't an email address" },
    ]);
  });

  it("says what is wrong and how to fix it", async () => {
    const dir = await project();
    await chmod(join(dir, ".ash", "check"), 0o644);
    const report = await doctor({
      exec: exec(false),
      env: {},
      nodeVersion: "20.11.1",
      dir,
      gh: gh(allLabels.slice(1), false),
      repo,
    });
    const byStatus = (s: string) =>
      report.findings.filter((f) => f.status === s).map((f) => f.what);
    expect(byStatus("fail")).toEqual([
      "Node 20.11.1 is too old",
      "o/r: the token can't push",
      ".ash/check isn't executable",
      "Docker isn't reachable",
      "No Claude Code credentials",
    ]);
    expect(byStatus("warn")).toEqual([
      `o/r: 1 of Ash's labels are missing (${allLabels[0] ?? ""})`,
    ]);
    expect(renderDoctor(report)).toContain("fix: run `chmod +x .ash/check` and commit it");
  });

  it("checks a GitHub App by its installation, not by /user", async () => {
    const appGh = (contents: string) => ({
      gh: {
        get: async (path: string) => {
          await Promise.resolve();
          if (path === "/user") throw new Error("installation tokens can't read /user");
          return { has_issues: true };
        },
        list: async () => {
          await Promise.resolve();
          return allLabels.map((name) => ({ name }));
        },
      } as unknown as GitHub,
      app: { bot: "ash-steview[bot]", permissions: { contents } },
    });
    const ok = await doctor({
      exec: exec(true),
      env: {},
      nodeVersion: "22.13.0",
      repo,
      ...appGh("write"),
    });
    const what = ok.findings.map((f) => `${f.status} ${f.what}`);
    expect(what).toContain("ok GitHub: signs in as the App ash-steview[bot]");
    expect(what).toContain("ok o/r: the App can push");
    const readOnly = await doctor({
      exec: exec(true),
      env: {},
      nodeVersion: "22.13.0",
      repo,
      ...appGh("read"),
    });
    expect(readOnly.findings.map((f) => `${f.status} ${f.what}`)).toContain(
      "fail o/r: the App can't push",
    );
  });

  it("points at ash init when the project has no .ash folder", async () => {
    const dir = await temp();
    await mkdir(join(dir, "src"));
    const report = await doctor({
      exec: exec(true),
      env: { ANTHROPIC_API_KEY: "k" },
      nodeVersion: "24.0.0",
      dir,
      gh: new Error("No GitHub token"),
    });
    expect(report.findings.map((f) => [f.status, f.fix])).toContainEqual([
      "fail",
      "run `ash init` in the project's checkout",
    ]);
    expect(report.config).toBeUndefined();
  });
});
