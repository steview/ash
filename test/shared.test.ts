import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { loadConfig, resolveConfig } from "../src/project/config.js";
import { doctor } from "../src/project/doctor.js";
import type { Prompter } from "../src/project/prompter.js";
import { setUp } from "../src/project/setup.js";
import { allowFiles, writtenPath } from "../src/project/shared.js";
import type { InitFlags } from "../src/project/wizard.js";
import { exec, type Exec } from "../src/util/exec.js";

/** A home folder with projects side by side in it, and Ash's own folder. */
let home: string;
let env: NodeJS.ProcessEnv;
const CONFIG = "~/suite/ash.yml";
const IMAGE = "~/suite/Containerfile";

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "ash-shared-")));
  env = { HOME: home };
});

const put = async (path: string, text: string): Promise<void> => {
  await mkdir(join(home, path, ".."), { recursive: true });
  await writeFile(join(home, path), text);
};
const read = (path: string): Promise<string> => readFile(join(home, path), "utf8");

async function app(name: string, config?: string): Promise<string> {
  await put(`${name}/go.mod`, "");
  if (config !== undefined) await put(`${name}/.ash/config.yml`, config);
  const dir = join(home, name);
  execFileSync("git", ["init", "--quiet", "--initial-branch=main"], { cwd: dir });
  return dir;
}

const machine: Exec = async (cmd, args, opts) =>
  cmd === "git" ? exec(cmd, args, opts) : { code: 1, stdout: "", stderr: "", timedOut: false };

async function init(dir: string, flags: InitFlags, ask?: Prompter): Promise<string> {
  const lines: string[] = [];
  await setUp(dir, flags, {
    exec: machine,
    env: { ASH_COMMIT_NAME: "A", ASH_COMMIT_EMAIL: "a@x.y", ...env },
    say: (l) => lines.push(l),
    ...(ask ? { ask } : {}),
    diagnose: () => Promise.resolve({ findings: [] }),
  });
  return lines.join("\n");
}

/** Answers questions by a piece of their wording, and takes the default for the rest. */
function person(answers: Record<string, string | boolean>) {
  const asked: string[] = [];
  const answer = <T>(message: string, usual: T): Promise<T> => {
    asked.push(message);
    const own = Object.entries(answers).find(([part]) => message.includes(part))?.[1];
    return Promise.resolve((own as T | undefined) ?? usual);
  };
  const ask: Prompter = {
    text: (message, opts) => answer(message, opts?.initial ?? ""),
    confirm: answer,
    select: (message, _choices, initial) => answer(message, initial),
    secret: () => Promise.reject(new Error("ash init asks for no secret")),
    note: () => undefined,
  };
  return { ask, asked };
}

describe("a config that extends a shared one", () => {
  const resolved = async (shared: string, own: string) => {
    await put("suite/ash.yml", shared);
    return (await resolveConfig(`extends: ${CONFIG}\n${own}`, { env, allow: [CONFIG] })).config;
  };

  it("starts from its settings, and wins where both say something", async () => {
    const config = await resolved(
      `plan_review: false\nimage: ${IMAGE}\negress: { mode: log, allow: [a.com] }\ncaches: [/a]\n`,
      "egress: { allow: [b.com] }\n",
    );
    expect(config).toMatchObject({
      plan_review: false,
      image: IMAGE,
      egress: { mode: "log", allow: ["b.com"] },
      caches: ["/a"],
      base: "main",
    });
  });

  it("takes nothing meant for another agent", async () => {
    const shared = "agent: { provider: opencode, model: opencode/big-pickle }\n";
    expect((await resolved(shared, "agent: { provider: claude-code }\n")).agent.model).toBe(
      undefined,
    );
    const same = await resolved("agent: { model: sonnet }\n", "agent: { provider: claude-code }\n");
    expect(same.agent.model).toBe("sonnet");
  });

  it("says which file is wrong or missing", async () => {
    await expect(resolved("chek: x\n", "")).rejects.toThrow(`shared config ${CONFIG} is invalid`);
    await expect(resolved("extends: ~/other.yml\n", "")).rejects.toThrow("can't extend another");
    await expect(
      resolveConfig("extends: ~/none.yml\n", { env, allow: ["~/none.yml"] }),
    ).rejects.toThrow("isn't on this machine");
    await expect(resolveConfig("extends: ../ash.yml\n", { env })).rejects.toThrow("outside");
  });

  it("opens no file that a person hasn't allowed on this machine", async () => {
    await put("private", "PRIVATE-KEY");
    const dir = await app("shop", "extends: ~/private\n");
    const err = await loadConfig(dir, { env }).catch(String);
    expect(err).toContain("hasn't been allowed on this machine");
    expect(err).not.toContain("PRIVATE-KEY");
    await put("shop/.ash/config.yml", "image: ~/private\n");
    await expect(loadConfig(dir, { env })).rejects.toThrow("--containerfile ~/private");
    await allowFiles(["~/private"], env);
    expect((await loadConfig(dir, { env })).image).toBe("~/private");
  });
});

describe("ash init with shared files", () => {
  it("shares settings between two projects, and keeps what is one project's own", async () => {
    const shop = await app("shop");
    const first = await init(shop, {
      config: CONFIG,
      containerfile: IMAGE,
      planReview: false,
      base: "develop",
    });
    expect(first).toContain(`wrote ${CONFIG}`);
    expect(first).toContain(`wrote ${IMAGE}`);
    expect(await read("suite/ash.yml")).toMatch(/^# Ash settings that several projects share/);
    expect(await read("suite/ash.yml")).not.toContain("base:");
    expect(await read("suite/Containerfile")).toContain("golang");
    await expect(read("shop/.ash/Containerfile")).rejects.toThrow();
    expect(await loadConfig(shop, { env })).toMatchObject({
      base: "develop",
      plan_review: false,
      image: IMAGE,
    });

    const before = await read("suite/ash.yml");
    const blog = await app("blog");
    await init(blog, { config: CONFIG, sandbox: "podman" });
    expect(await read("suite/ash.yml")).toBe(before);
    expect(await loadConfig(blog, { env })).toMatchObject({
      base: "main",
      plan_review: false,
      image: IMAGE,
      sandbox: "podman",
    });
    await expect(read("blog/.ash/Containerfile")).rejects.toThrow();
  });

  it("moves a project's settings and comments into a new shared config", async () => {
    const dir = await app("shop", "# ours\nplan_review: false # quick\ncheck: bin/check\n");
    await init(dir, { config: CONFIG });
    expect(await read("suite/ash.yml")).toContain("# ours\nplan_review: false # quick\n");
    expect(await read("suite/ash.yml")).not.toContain("check: ");
    expect(await loadConfig(dir, { env })).toMatchObject({
      plan_review: false,
      check: "bin/check",
    });
  });

  it("asks where they are, and nothing the shared config answers", async () => {
    await put("suite/ash.yml", `image: ${IMAGE}\nplan_review: false\n`);
    await put("suite/Containerfile", "FROM scratch\n");
    const dir = await app("shop");
    const { ask, asked } = person({ "settings for this project": "shared", "path?": CONFIG });
    await init(dir, {}, ask);
    expect(asked.join("\n")).not.toMatch(/Dockerfile|agents run|coding agent|plan to|named/);
    expect((await loadConfig(dir, { env })).plan_review).toBe(false);
  });

  it("asks before using a file the repository names", async () => {
    await put("suite/ash.yml", "plan_review: false\n");
    const dir = await app("shop", `extends: ${CONFIG}\n`);
    await expect(init(dir, {})).rejects.toThrow("hasn't been allowed");
    await expect(init(dir, {}, person({}).ask)).rejects.toThrow("hasn't been allowed");
    await init(dir, {}, person({ "May Ash use": true }).ask);
    expect((await loadConfig(dir, { env })).plan_review).toBe(false);
  });

  it("puts a Containerfile anywhere in the project too, but not a shared config", async () => {
    const dir = await app("shop");
    await init(dir, { containerfile: "docker/ash.Dockerfile" });
    expect(await read("shop/docker/ash.Dockerfile")).toContain("golang");
    expect((await loadConfig(dir, { env })).image).toBe("docker/ash.Dockerfile");
    await expect(init(dir, { config: "ash.yml" })).rejects.toThrow("outside the project");
  });

  it("writes a path so that it works on another machine where it can", () => {
    const at = (typed: string) =>
      writtenPath(typed, "/h/code/app/docs", "/h/code/app", { HOME: "/h" });
    expect(at("../x")).toBe("x");
    expect(at("../../suite/x")).toBe("~/code/suite/x");
    expect(at("~/x")).toBe("~/x");
    expect(at("/srv/x")).toBe("/srv/x");
  });
});

describe("ash doctor with shared files", () => {
  it("says when one isn't allowed or isn't here", async () => {
    await put("suite/ash.yml", `image: ${IMAGE}\n`);
    const dir = await app("shop", `extends: ${CONFIG}\n`);
    await put("shop/.ash/check", "");
    const about = async (part: string) =>
      (await doctor({ exec: machine, env, nodeVersion: "22.13.0", dir })).findings.find((f) =>
        f.what.includes(part),
      );
    expect(await about(CONFIG)).toMatchObject({
      status: "fail",
      fix: expect.stringContaining(`ash init --config ${CONFIG}`) as string,
    });
    await allowFiles([CONFIG], env);
    expect(await about(CONFIG)).toMatchObject({ status: "ok" });
    expect(await about(IMAGE)).toMatchObject({ status: "fail" });
    await put("suite/Containerfile", "FROM scratch\n");
    expect(await about(IMAGE)).toMatchObject({ status: "ok" });
    await rm(join(home, "suite/ash.yml"));
    expect((await about(CONFIG))?.what).toContain("isn't on this machine");
  });
});
