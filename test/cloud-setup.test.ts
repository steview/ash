import { chmod, mkdir, mkdtemp, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ROUTINE_PROMPT } from "../src/cloud/cloud.js";
import { tryRoutine, type Trial } from "../src/cloud/trial.js";
import { setUpCloud, tokenName, triggerId } from "../src/project/cloud-setup.js";
import { parseConfig } from "../src/project/config.js";
import { Cancelled, type Prompter } from "../src/project/prompter.js";
import { savedNames, saveSecret } from "../src/project/secrets.js";
import { copy } from "../src/util/clipboard.js";
import { exec, run, type Exec } from "../src/util/exec.js";
import { fakeDocker } from "./fake-docker.js";

const FIRE = "https://api.anthropic.com/v1/claude_code/routines/";
const temp = async (): Promise<string> => realpath(await mkdtemp(join(tmpdir(), "ash-cs-")));

async function checkout(
  root: string,
  path: string,
  config: string | undefined = "# Ours\ncheck: make test\n",
  host = "github.com",
): Promise<string> {
  const dir = join(root, path.replace("/", "-"));
  await mkdir(join(dir, ".ash"), { recursive: true });
  await run(exec, "git", ["init", "--quiet", "--initial-branch=main", dir]);
  await run(exec, "git", ["-C", dir, "remote", "add", "origin", `git@${host}:${path}.git`]);
  if (config) await writeFile(join(dir, ".ash", "config.yml"), config);
  return dir;
}

/** Changes to a good test result. */
type Reply = Omit<Partial<Trial>, "check"> & { check?: Trial["check"] | undefined };
type Answer = string | boolean | Error;

/** Answers by a piece of the question, refusing what isn't valid as a terminal would. */
function person(answers: Record<string, Answer>) {
  const asked: string[] = [];
  const notes: string[] = [];
  const answer = (message: string): string | boolean | undefined => {
    asked.push(message);
    const found = Object.entries(answers).find(([part]) => message.includes(part))?.[1];
    if (found instanceof Error) throw found;
    return found;
  };
  const checked = (value: string, validate?: (v: string) => string | undefined): string => {
    const problem = validate?.(value);
    if (problem) throw new Error(problem);
    return value;
  };
  const ask: Prompter = {
    text: async (message, opts = {}) => {
      await Promise.resolve();
      return checked((answer(message) as string | undefined) ?? opts.initial ?? "", opts.validate);
    },
    secret: async (message, validate) => {
      await Promise.resolve();
      return checked((answer(message) as string | undefined) ?? "", validate);
    },
    confirm: async (message, initial) => {
      await Promise.resolve();
      return (answer(message) as boolean | undefined) ?? initial;
    },
    select: () => Promise.reject(new Error("nothing to choose")),
    note: (message, title) => notes.push(`${title ?? ""}\n${message}`),
  };
  return { ask, asked, notes };
}

async function setup(
  root: string,
  dirs: string[],
  answers: Record<string, Answer>,
  opts: { env?: NodeJS.ProcessEnv; trial?: Reply | Error; copied?: boolean } = {},
) {
  const who = person(answers);
  const lines: string[] = [];
  const tested: string[] = [];
  const copied: string[] = [];
  const home = join(root, "home");
  const ok = await setUpCloud(dirs, {
    exec,
    env: { ASH_HOME: home, ...opts.env },
    say: (l) => lines.push(l),
    ask: who.ask,
    copy: (text) => {
      copied.push(text);
      return Promise.resolve(opts.copied ?? true);
    },
    test: async (project, t) => {
      await Promise.resolve();
      tested.push(`${project.path} ${t.routine.id} ${t.routine.token} ${t.config.check}`);
      if (opts.trial instanceof Error) throw opts.trial;
      const reply = {
        sessionUrl: "https://claude.ai/code/s1",
        answered: true,
        check: { label: "check", code: 0, timedOut: false, sha: "x", output: "" },
        ...opts.trial,
      };
      const { check, ...rest } = reply;
      return check ? { ...rest, check } : rest;
    },
  });
  const secrets = (): Promise<string> => readFile(join(home, "secrets.env"), "utf8");
  const config = (dir: string): Promise<string> =>
    readFile(join(dir, ".ash", "config.yml"), "utf8");
  return { ok, out: lines.join("\n"), tested, copied, secrets, config, home, ...who };
}

describe("ash cloud-setup", () => {
  it("sets up and tests several repositories, each with its own routine and token", async () => {
    const root = await temp();
    const api = await checkout(root, "acme/api");
    const web = await checkout(root, "acme/web-app");
    const r = await setup(root, [api, web], {
      "token for acme/api": "sk-ant-oat01-aaa",
      "Fire URL for acme/api": `${FIRE}trig_api/fire`,
      "token for acme/web-app": "sk-ant-oat01-www",
      "Fire URL for acme/web-app": "trig_web",
    });
    expect(r.ok).toBe(true);
    expect(r.copied).toEqual([ROUTINE_PROMPT, ROUTINE_PROMPT]);
    expect(await r.config(api)).toMatch(/^# Ours\n/);
    expect(parseConfig(await r.config(api))).toMatchObject({
      check: "make test",
      sandbox: "claude-cloud",
      cloud: { routine: "trig_api", token_env: "ASH_ROUTINE_TOKEN_API" },
    });
    expect(parseConfig(await r.config(web)).cloud).toEqual({
      container: false,
      routine: "trig_web",
      token_env: "ASH_ROUTINE_TOKEN_WEB_APP",
    });
    expect(r.tested).toEqual([
      "acme/api trig_api sk-ant-oat01-aaa make test",
      "acme/web-app trig_web sk-ant-oat01-www make test",
    ]);
    const file = join(r.home, "secrets.env");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const loaded = await run(exec, "sh", [
      "-c",
      `. "${file}"; echo $ASH_ROUTINE_TOKEN_API $ASH_ROUTINE_TOKEN_WEB_APP`,
    ]);
    expect(loaded).toBe("sk-ant-oat01-aaa sk-ant-oat01-www");
    // The tokens go in the secrets file and nowhere else.
    const seen = [r.out, ...r.notes, ...r.asked, await r.config(api), await r.config(web)].join();
    expect(seen).not.toContain("sk-ant-oat01-");
    expect(r.notes.join()).toContain("acme/web-app, and no other");
    expect(r.out).toContain("edit the task, and copy it from the API trigger");
  });

  it("carries on after stopping, without asking again for what is saved", async () => {
    const root = await temp();
    const api = await checkout(root, "acme/api");
    const web = await checkout(root, "acme/web");
    const first = await setup(root, [api, web], {
      "token for acme/api": "sk-ant-oat01-aaa",
      "Fire URL for acme/api": "trig_api",
      "token for acme/web": new Cancelled("Stopped."),
    });
    expect(first.ok).toBe(false);
    expect(first.tested).toEqual([]);
    expect(first.out).toContain("What was saved stays");
    expect(parseConfig(await first.config(web)).cloud).toEqual({ container: false });

    const again = await setup(
      root,
      [api, web],
      { "token for acme/web": "sk-ant-oat01-www", "Fire URL for acme/web": "trig_web" },
      { env: { ASH_ROUTINE_TOKEN_API: "sk-ant-oat01-aaa" } },
    );
    expect(again.ok).toBe(true);
    expect(again.asked.filter((q) => q.includes("acme/api"))).toEqual([
      "acme/api already has routine trig_api and a token. Keep them?",
    ]);
    expect(again.tested).toHaveLength(2);
  });

  it("keeps a token that was pasted before stopping, because it is shown only once", async () => {
    const root = await temp();
    const api = await checkout(root, "acme/api");
    const r = await setup(root, [api], {
      "Paste the token": "sk-ant-oat01-a",
      "Fire URL": new Cancelled("Stopped."),
    });
    expect(r.ok).toBe(false);
    expect(await r.secrets()).toContain("ASH_ROUTINE_TOKEN_API='sk-ant-oat01-a'");
  });

  it("doesn't test a token this terminal hasn't loaded, and says how to load it", async () => {
    const root = await temp();
    const api = await checkout(root, "acme/api", "cloud: { routine: trig_1 }\n");
    await saveSecret(join(root, "home", "secrets.env"), "ASH_ROUTINE_TOKEN", "sk-ant-oat01-a");
    const r = await setup(root, [api], {});
    expect(r.tested).toEqual([]);
    expect(r.out).toContain("ASH_ROUTINE_TOKEN isn't loaded in this terminal");
    expect(r.out).toContain(`. "${join(r.home, "secrets.env")}"`);
    expect(parseConfig(await r.config(api))).toMatchObject({
      sandbox: "claude-cloud",
      cloud: { routine: "trig_1" },
    });
  });

  it("asks only for the id when someone saved the token by hand", async () => {
    const root = await temp();
    const api = await checkout(root, "acme/api");
    const r = await setup(
      root,
      [api],
      { "Is it for acme/api": true, "Fire URL": "trig_api" },
      { env: { ASH_ROUTINE_TOKEN_API: "sk-ant-oat01-hand" } },
    );
    expect(r.asked.some((q) => q.includes("Paste the token"))).toBe(false);
    expect(r.copied).toEqual([]);
    expect(r.tested).toEqual(["acme/api trig_api sk-ant-oat01-hand make test"]);
  });

  it("never takes over another repository's variable", async () => {
    const root = await temp();
    const one = await checkout(root, "acme/api");
    const two = await checkout(root, "other/api");
    const r = await setup(root, [one, two], {
      "token for acme/api": "sk-ant-oat01-aaa",
      "Fire URL for acme/api": "trig_1",
      "token for other/api": "sk-ant-oat01-ooo",
      "Fire URL for other/api": "trig_2",
    });
    expect(parseConfig(await r.config(two)).cloud.token_env).toBe("ASH_ROUTINE_TOKEN_OTHER_API");

    const three = await checkout(root, "third/api");
    const later = await setup(root, [three], {
      "token for third/api": "sk-ant-oat01-ttt",
      "Fire URL for third/api": "trig_3",
    });
    expect(parseConfig(await later.config(three)).cloud.token_env).toBe(
      "ASH_ROUTINE_TOKEN_THIRD_API",
    );
  });

  it("replaces a routine and its token when asked to", async () => {
    const root = await temp();
    const api = await checkout(
      root,
      "acme/api",
      "sandbox: claude-cloud\ncloud: { routine: trig_1 }\n",
    );
    const r = await setup(
      root,
      [api],
      { "Keep them": false, "Paste the token": "sk-ant-oat01-new", "Fire URL": "trig_2" },
      { env: { ASH_ROUTINE_TOKEN: "sk-ant-oat01-old" } },
    );
    expect(r.tested).toEqual(["acme/api trig_2 sk-ant-oat01-new .ash/check"]);
    expect(parseConfig(await r.config(api)).cloud).toEqual({ container: false, routine: "trig_2" });
  });

  it("prints the prompt where there is no clipboard", async () => {
    const root = await temp();
    const api = await checkout(root, "acme/api");
    const r = await setup(
      root,
      [api],
      { "Paste the token": "sk-ant-oat01-a", "Fire URL": "trig_1", Test: false },
      { copied: false },
    );
    expect(r.out).toContain(ROUTINE_PROMPT);
    expect(r.tested).toEqual([]);
    expect(r.ok).toBe(true);
  });

  it.each<[string, Reply | Error, boolean, string]>([
    ["no check on the base yet", { check: undefined }, true, "isn't on main yet"],
    [
      "a failing check",
      { check: { label: "check", code: 1, timedOut: false, sha: "x", output: "no postgres" } },
      false,
      "no postgres",
    ],
    ["silence", { answered: false }, false, "nothing came back in time"],
    ["a session that stopped", { stopped: "Access: blocked" }, false, "Access: blocked"],
    [
      "a container that didn't start",
      { check: undefined, failed: "no such package" },
      false,
      "no such package",
    ],
    ["a refused token", new Error("failed with 401: no match"), false, "401: no match"],
  ])("reports %s", async (_, trial, ok, says) => {
    const root = await temp();
    const api = await checkout(root, "acme/api");
    const r = await setup(
      root,
      [api],
      { "Paste the token": "sk-ant-oat01-a", "Fire URL": "trig_1" },
      { trial },
    );
    expect(r.ok).toBe(ok);
    expect(r.out).toContain(says);
  });

  it("refuses a checkout that can't use cloud sessions before it asks anything", async () => {
    const root = await temp();
    const good = await checkout(root, "acme/api");
    const bare = await checkout(root, "acme/bare", "");
    const lab = await checkout(root, "acme/lab", "", "gitlab.com");
    const other = await checkout(
      root,
      "acme/oc",
      "agent: { provider: opencode, model: opencode/x }\n",
    );
    await expect(setup(root, [good, bare], {})).rejects.toThrow("Run `ash init` there first");
    await expect(setup(root, [good, lab], {})).rejects.toThrow("need a repository on GitHub");
    await expect(setup(root, [good, other], {})).rejects.toThrow("uses another agent");
    await expect(stat(join(root, "home", "secrets.env"))).rejects.toThrow();
  });

  it("refuses a token pasted where it would show, without repeating it", async () => {
    const root = await temp();
    const api = await checkout(root, "acme/api");
    const wrong = setup(root, [api], {
      "Paste the token": "sk-ant-oat01-a",
      "Fire URL": "sk-ant-oat01-secret",
    });
    await expect(wrong).rejects.toThrow("Generate a new one");
    await expect(wrong).rejects.not.toThrow("oat01-secret");
  });
});

describe("what cloud-setup reads and writes", () => {
  it("finds the trigger id in what people copy", () => {
    for (const text of [
      "trig_01A",
      ` ${FIRE}trig_01A/fire\n`,
      "https://claude.ai/code/routines/trig_01A",
    ])
      expect(triggerId(text)).toBe("trig_01A");
    for (const text of ["", "trig_", "session_1", "trig_1; rm"])
      expect(triggerId(text)).toBeUndefined();
  });

  it("names a variable the config accepts, whatever the repository is called", () => {
    for (const path of ["a/web", "a/my.site-2", "a/.github", "a/---", "a/_x_"])
      expect(parseConfig(`cloud: { token_env: ${tokenName(path)} }`).cloud.token_env).toBe(
        tokenName(path),
      );
    expect(tokenName("a-b/c.d", true)).toBe("ASH_ROUTINE_TOKEN_A_B_C_D");
  });

  it("adds to a secrets file, keeping what is there and making it private", async () => {
    const file = join(await temp(), "secrets.env");
    await writeFile(file, "# mine\nexport A='1'\nexport EMPTY=''\nB=2\nexport GONE=1\nGONE=", {
      mode: 0o644,
    });
    await chmod(file, 0o644);
    await saveSecret(file, "C", "sk-ant-x_1");
    expect(await readFile(file, "utf8")).toMatch(
      /^# mine\nexport A='1'[^]*\nexport C='sk-ant-x_1'\n$/,
    );
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect([...(await savedNames(file))].sort()).toEqual(["A", "B", "C"]);
    await expect(saveSecret(file, "D", "x'; rm -rf ~")).rejects.toThrow("can't be saved");
    await expect(saveSecret(file, "D", "x'; rm")).rejects.not.toThrow("rm");
  });

  it("copies with the first clipboard command that works", async () => {
    const ran: string[] = [];
    const only =
      (works: string): Exec =>
      (_cmd, args, opts) => {
        const command = args[1] ?? "";
        if (command.startsWith(works)) ran.push(`${works}: ${opts?.input ?? ""}`);
        const code = command.startsWith(works) ? 0 : 127;
        return Promise.resolve({ code, stdout: "", stderr: "", timedOut: false });
      };
    expect(await copy(only("pbcopy"), "hi", "darwin")).toBe(true);
    expect(await copy(only("xclip"), "hi", "linux")).toBe(true);
    expect(await copy(only("none"), "hi", "linux")).toBe(false);
    expect(ran).toEqual(["pbcopy: hi", "xclip: hi"]);
  });
});

describe("testing a routine", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  /** A forge with the given files, and an API whose sessions do what their payload says. */
  async function world(
    files: Record<string, string>,
    session: "works" | "silent" | "refused",
    config = "timeouts: { check_minutes: 1 }",
  ) {
    const root = await temp();
    const { fake, env: fakeEnv } = await fakeDocker(root);
    const forge = join(root, "forge.git");
    const seed = join(root, "seed");
    await run(exec, "git", ["init", "--quiet", "--bare", "--initial-branch=main", forge]);
    await run(exec, "git", ["init", "--quiet", "--initial-branch=main", seed]);
    await mkdir(join(seed, ".ash"));
    for (const [name, text] of Object.entries(files))
      await writeFile(join(seed, name), text, { mode: 0o755 });
    const git = ["-C", seed, "-c", "user.name=A", "-c", "user.email=a@x.y"];
    await run(exec, "git", [...git, "add", "--all"]);
    await run(exec, "git", [...git, "commit", "--quiet", "--message", "Start"]);
    await run(exec, "git", [...git, "push", "--quiet", forge, "main"]);
    vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
      if (session === "refused")
        return new Response(JSON.stringify({ error: { message: "no match" } }), { status: 401 });
      if (session === "works") {
        const { text } = JSON.parse(init.body) as { text: string };
        const first = /First command:\n```\n([^]*?)\n```/.exec(text)?.[1] ?? "false";
        const clone = join(root, "session");
        await run(exec, "git", ["clone", "--quiet", forge, clone]);
        const env = {
          ...process.env,
          ...fakeEnv,
          ASH_DIR: join(root, "ash"),
          ASH_WORKSPACE: join(root, "workspace"),
        };
        await run(exec, "bash", ["-c", first.replaceAll("/tmp/", `${root}/`)], { cwd: clone, env });
        await run(exec, "bash", [join(root, "ash", "finish.sh")], { cwd: clone, env });
      }
      return new Response(
        JSON.stringify({ claude_code_session_id: "s", claude_code_session_url: "https://s" }),
      );
    });
    const lines: string[] = [];
    const go = (): Promise<Trial> =>
      tryRoutine(exec, {
        routine: { id: "trig_1", token: "t" },
        cloneUrl: forge,
        config: parseConfig(config),
        env: {},
        say: (l) => lines.push(l),
        everyMs: 5,
        patienceMs: 10,
        timeoutMs: 30,
      });
    const branches = (): Promise<string> =>
      run(exec, "git", ["-C", forge, "for-each-ref", "--format=%(refname:short)"]);
    return { go, lines, branches, fake };
  }

  it("runs the project's check in the session and leaves no branch behind", async () => {
    const w = await world({ ".ash/check": "#!/bin/sh\necho hello\nexit 3\n" }, "works");
    const trial = await w.go();
    expect(trial).toMatchObject({ answered: true, check: { code: 3, output: "hello\n" } });
    expect(await w.branches()).toBe("main");
  });

  const CONTAINER = "timeouts: { check_minutes: 1 }\ncloud: { container: true }";
  const PROJECT = {
    ".ash/check": '#!/bin/sh\necho "in container: $IN_CONTAINER"\n',
    ".ash/Containerfile": "FROM node:22\n",
  };

  it("runs the check in the project's container, if tickets do", async () => {
    const w = await world(PROJECT, "works", `${CONTAINER}\nenv: { MODE: a }`);
    const trial = await w.go();
    expect(trial.check).toMatchObject({ code: 0, output: "in container: yes\n" });
    expect(await readFile(join(w.fake, "calls"), "utf8")).toContain("--env MODE=a");
  });

  it("says why when the container doesn't start", async () => {
    const w = await world(PROJECT, "works", CONTAINER);
    await writeFile(join(w.fake, "no-build"), "");
    const trial = await w.go();
    expect(trial.failed).toContain("error: no such package");
    expect(trial.check).toBeUndefined();
    expect(await w.branches()).toBe("main");
  });

  it("starts no session when the base has no Containerfile", async () => {
    const w = await world({ ".ash/check": "#!/bin/sh\n" }, "works", CONTAINER);
    await expect(w.go()).rejects.toThrow("No stack image: .ash/Containerfile is missing on main");
    expect(await w.branches()).toBe("main");
  });

  it("still tests the connection when the base has no check yet", async () => {
    const w = await world({ "README.md": "hi" }, "works");
    const trial = await w.go();
    expect(trial.answered).toBe(true);
    expect(trial.check).toBeUndefined();
  });

  it("says what may be wrong when a session is silent, then gives up and tidies up", async () => {
    const w = await world({ "README.md": "hi" }, "silent");
    expect((await w.go()).answered).toBe(false);
    expect(w.lines.join()).toContain("wrong repository or prompt");
    expect(await w.branches()).toBe("main");
  });

  it("tidies up when the token is refused", async () => {
    const w = await world({ "README.md": "hi" }, "refused");
    await expect(w.go()).rejects.toThrow("401: no match");
    expect(await w.branches()).toBe("main");
  });
});
