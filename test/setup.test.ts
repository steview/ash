import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { projectName, type ProjectSpec } from "../src/hosts/resolve.js";
import { parseConfig } from "../src/project/config.js";
import { Cancelled, type Prompter } from "../src/project/prompter.js";
import { looksSecret, missingSecrets } from "../src/project/secrets.js";
import { setUp } from "../src/project/setup.js";
import { editConfig, projectFromRemote, type InitFlags } from "../src/project/wizard.js";
import { exec, type Exec } from "../src/util/exec.js";

const git = (dir: string, ...args: string[]): void => {
  execFileSync("git", args, { cwd: dir, stdio: "ignore" });
};

/** A git checkout of `acme/shop` with the given files. */
async function checkout(files: Record<string, string> = { "go.mod": "" }, branch = "main") {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "ash-setup-")));
  git(dir, "init", "-b", branch);
  git(dir, "remote", "add", "origin", "git@github.com:acme/shop.git");
  for (const [name, text] of Object.entries(files)) {
    await mkdir(join(dir, name, ".."), { recursive: true });
    await writeFile(join(dir, name), text);
  }
  return dir;
}

/** Real git, with a known identity, and no container runtime. */
const machine: Exec = async (cmd, args, opts) => {
  if (cmd !== "git") return { code: 1, stdout: "", stderr: "", timedOut: false };
  if (args[0] === "config")
    return {
      code: 0,
      stdout: args[2] === "user.name" ? "Ada\n" : "ada@work.example\n",
      stderr: "",
      timedOut: false,
    };
  return exec(cmd, args, opts);
};

/**
 * Answers questions by a piece of their wording, and takes the default for the
 * rest. As a person's terminal would, it refuses an answer that isn't valid.
 */
function person(answers: Record<string, string | boolean> = {}) {
  const asked: string[] = [];
  const answer = (message: string): string | boolean | undefined => {
    asked.push(message);
    return Object.entries(answers).find(([part]) => message.includes(part))?.[1];
  };
  const ask: Prompter = {
    text: async (message, opts = {}) => {
      await Promise.resolve();
      const value = (answer(message) as string | undefined) ?? opts.initial ?? "";
      const problem = opts.validate?.(value);
      if (problem) throw new Error(`${message}: ${problem}`);
      return value;
    },
    confirm: async (message, initial) => {
      await Promise.resolve();
      return (answer(message) as boolean | undefined) ?? initial;
    },
    select: async (message, choices, initial) => {
      await Promise.resolve();
      const value = answer(message) ?? initial;
      const choice = choices.find((c) => c.value === value);
      if (!choice) throw new Error(`${message}: no choice ${String(value)}`);
      return choice.value;
    },
    secret: () => Promise.reject(new Error("ash init asks for no secret")),
    note: () => undefined,
  };
  return { ask, asked };
}

async function init(
  dir: string,
  flags: InitFlags,
  opts: { ask?: Prompter; env?: NodeJS.ProcessEnv; labelsFail?: boolean } = {},
) {
  const lines: string[] = [];
  const labelled: string[] = [];
  const checked: (ProjectSpec | undefined)[] = [];
  const home = await mkdtemp(join(tmpdir(), "ash-home-"));
  const ok = await setUp(dir, flags, {
    exec: machine,
    env: { ASH_HOME: home, ...opts.env },
    say: (l) => lines.push(l),
    ...(opts.ask ? { ask: opts.ask } : {}),
    addLabels: async (p) => {
      await Promise.resolve();
      if (opts.labelsFail) throw new Error("no token");
      labelled.push(projectName(p));
    },
    diagnose: async (_, p) => {
      await Promise.resolve();
      checked.push(p);
      return { findings: [{ status: "ok", what: "fine" }] };
    },
  });
  const read = (name: string) => readFile(join(dir, ".ash", name), "utf8");
  return { ok, out: lines.join("\n"), labelled, checked, home, read };
}

describe("ash init without questions", () => {
  it("takes every default, finds the project from git, and leaves the tracker alone", async () => {
    const dir = await checkout();
    const r = await init(dir, {});
    expect(r.ok).toBe(true);
    expect(parseConfig(await r.read("config.yml"))).toEqual(parseConfig(""));
    expect(await r.read("check")).toContain("go test ./...");
    expect(r.checked.map((p) => p && projectName(p))).toEqual(["acme/shop"]);
    expect(r.labelled).toEqual([]);
    expect(r.out).toContain("ash serve --repo acme/shop");
    await expect(stat(join(r.home, "secrets.env"))).rejects.toThrow();
  });

  it("does what each flag says", async () => {
    const dir = await checkout({ "README.md": "" });
    const r = await init(dir, {
      repo: "acme/shop@linear:shp",
      base: "develop",
      check: "make test",
      baseImage: "elixir:1.18",
      sandbox: "podman",
      agent: "opencode",
      model: "qwen",
      endpoint: "http://localhost:11434/v1",
      context: "65536",
      planReview: false,
      commitName: "Bo",
      commitEmail: "bo@example.com",
      creditAgent: false,
    });
    expect(parseConfig(await r.read("config.yml"))).toMatchObject({
      base: "develop",
      sandbox: "podman",
      agent: {
        provider: "opencode",
        model: "qwen",
        endpoint: { url: "http://localhost:11434/v1", context: 65536 },
      },
      plan_review: false,
      commits: { name: "Bo", email: "bo@example.com", credit_agent: false },
    });
    expect(await r.read("Containerfile")).toContain("FROM elixir:1.18\n");
    expect(await r.read("check")).toMatch(/set -eu\nmake test\n$/);
    expect(r.labelled).toEqual(["acme/shop@linear:SHP"]);
  });

  it("sets up claude-cloud with its routine", async () => {
    const r = await init(await checkout(), { sandbox: "claude-cloud", routine: "trig_01Ab" });
    expect(parseConfig(await r.read("config.yml"))).toMatchObject({
      sandbox: "claude-cloud",
      cloud: { routine: "trig_01Ab" },
    });
    expect(r.out).toContain("ASH_ROUTINE_TOKEN: ");
    expect(await r.read("config.yml")).not.toContain("token_env");
  });

  it("names the routine's own token variable, from the option or the answer", async () => {
    const dir = await checkout();
    const r = await init(dir, {
      sandbox: "claude-cloud",
      routine: "trig_01Ab",
      routineTokenEnv: "ASH_ROUTINE_TOKEN_API",
    });
    expect(parseConfig(await r.read("config.yml")).cloud).toMatchObject({
      routine: "trig_01Ab",
      token_env: "ASH_ROUTINE_TOKEN_API",
    });
    expect(r.out).toContain("ASH_ROUTINE_TOKEN_API: ");
    expect(r.out).not.toContain("ASH_ROUTINE_TOKEN: ");

    const kept = await init(dir, {});
    expect(parseConfig(await kept.read("config.yml")).cloud.token_env).toBe(
      "ASH_ROUTINE_TOKEN_API",
    );
    const { ask } = person({ "Which environment variable": "ASH_ROUTINE_TOKEN_WEB" });
    const asked = await init(dir, {}, { ask });
    expect(parseConfig(await asked.read("config.yml")).cloud.token_env).toBe(
      "ASH_ROUTINE_TOKEN_WEB",
    );
  });

  it("doesn't repeat what was given as the token variable's name", async () => {
    const wrong = init(await checkout(), {
      sandbox: "claude-cloud",
      routineTokenEnv: "0123456789abcdef",
    });
    await expect(wrong).rejects.toThrow("takes a variable's name");
    await expect(wrong).rejects.not.toThrow("0123456789abcdef");
  });

  it.each<[InitFlags, string]>([
    [{ sandbox: "vm" }, "--sandbox must be docker, podman, daytona, claude-cloud"],
    [{ agent: "opencode" }, "OpenCode needs a model"],
    [{ agent: "opencode", sandbox: "claude-cloud", model: "opencode/x" }, "Claude Code only"],
    [{ endpoint: "http://localhost:1/v1", agent: "claude-code" }, "only for --agent opencode"],
    [{ routine: "trig_1" }, "only for --sandbox claude-cloud"],
    [{ routineTokenEnv: "ASH_ROUTINE_TOKEN_A" }, "only for --sandbox claude-cloud"],
    [{ routineTokenEnv: "GITHUB_TOKEN", sandbox: "claude-cloud" }, "must be ASH_ROUTINE_TOKEN"],
    [{ commitEmail: "nope" }, "isn't an email address"],
    [{ model: "sk-ant-oat01-abc" }, "looks like a secret"],
    [{ repo: "shop" }, "expected owner/name"],
    [{ branchName: "feature/{slug}" }, "--branch-name needs {key} or {ticket}"],
    [{ pullTitle: "{ticket}" }, "--pull-title needs {title}"],
  ])("refuses %j and writes nothing", async (flags, message) => {
    const dir = await checkout();
    const error = await init(dir, flags).then(
      () => "",
      (e: unknown) => String(e),
    );
    expect(error).toContain(message);
    expect(error).not.toContain("sk-ant-oat01");
    await expect(stat(join(dir, ".ash"))).rejects.toThrow();
  });

  it("says where the stacks are when there is none at the root", async () => {
    const dir = await checkout({ "web/package.json": "", "api/go.mod": "", "docs/a.md": "" });
    expect((await init(dir, {})).out).toContain("Found Go in api, Node in web");
  });

  it("names what a compose file starts, which the check may need", async () => {
    const compose = "services:\n  web: { build: . }\n  db: { image: 'postgres:17' }\n";
    const r = await init(await checkout({ "go.mod": "", "docker-compose.yml": compose }), {});
    expect(r.out).toContain("doesn't read docker-compose.yml, which starts db (postgres:17)");
    const broken = await init(await checkout({ "go.mod": "", "compose.yml": "services: [" }), {});
    expect(broken.out).toContain("If the check needs a database");
  });

  it("works from the branch in use when there is no main, and at the root from a subfolder", async () => {
    const dir = await checkout({ "go.mod": "", "docs/x.md": "" }, "trunk");
    const r = await init(join(dir, "docs"), {});
    expect(parseConfig(await readFile(join(dir, ".ash/config.yml"), "utf8")).base).toBe("trunk");
    expect(r.out).toContain("onto trunk");
  });

  it("changes only what it is told to in a project that is set up already", async () => {
    const config = "# ours\nplan_review: false # quick\nreview: { max_fix_rounds: 3 }\n";
    const dir = await checkout({ "go.mod": "", ".ash/config.yml": config, ".ash/check": "mine" });
    const same = await init(dir, {});
    expect(await same.read("config.yml")).toBe(config);
    const r = await init(dir, { sandbox: "podman", check: "make" });
    const text = await r.read("config.yml");
    expect(text).toContain("# ours\nplan_review: false # quick");
    expect(parseConfig(text)).toMatchObject({ sandbox: "podman", review: { max_fix_rounds: 3 } });
    expect(await r.read("check")).toBe("mine");
    expect(r.out).toContain("--check wasn't used");
  });

  it("leaves an invalid config alone", async () => {
    const dir = await checkout({ ".ash/config.yml": "nonsense: 1\n" });
    await expect(init(dir, { base: "x" })).rejects.toThrow("config.yml is invalid");
    expect(await readFile(join(dir, ".ash/config.yml"), "utf8")).toBe("nonsense: 1\n");
  });

  it("says so when the labels can't be added, after writing the files", async () => {
    const r = await init(await checkout(), { repo: "acme/shop" }, { labelsFail: true });
    expect(r.ok).toBe(false);
    expect(r.out).toContain("couldn't add Ash's labels to acme/shop: no token");
    expect(await r.read("check")).toContain("go test");
  });
});

describe("ash init with questions", () => {
  it("asks, and writes only what differs from the defaults", async () => {
    const { ask } = person({
      "tickets live": "linear",
      "Linear team": "SHP",
      "project is healthy": "make ci",
      "right?": false,
      "What name": "Bo",
      "what email": "bo@example.com",
    });
    const r = await init(await checkout(), {}, { ask });
    const text = await r.read("config.yml");
    expect(text.split("\n").filter((l) => l && !l.startsWith("#"))).toEqual([
      "commits:",
      "  name: Bo",
      "  email: bo@example.com",
    ]);
    expect(text).toContain("`ash doctor` prints every setting");
    expect(await r.read("check")).toContain("\nmake ci\n");
    expect(r.labelled).toEqual(["acme/shop@linear:SHP"]);
  });

  it("doesn't ask what a flag has answered", async () => {
    const all = person();
    await init(await checkout(), {}, { ask: all.ask });
    const some = person();
    await init(
      await checkout(),
      { repo: "acme/shop", sandbox: "docker", planReview: true, labels: false },
      { ask: some.ask },
    );
    expect(all.asked).toHaveLength(14);
    expect(some.asked.join("\n")).not.toMatch(/Which project|tickets live|agents run|plan|labels/);
    expect(some.asked).toHaveLength(9);
  });

  it("sets how branches and pull requests are named", async () => {
    const pulls = async (flags: InitFlags, ask?: Prompter) =>
      parseConfig(
        await (await init(await checkout(), flags, ask ? { ask } : {})).read("config.yml"),
      ).pulls;
    expect(await pulls({}, person({ "pull requests be named": "conventional" }).ask)).toMatchObject(
      {
        branch: "{type}/{key}-{slug}",
        title: "{type}: {title} ({ticket})",
      },
    );
    const own = person({
      "pull requests be named": "own",
      "branches be named": "work/{ticket}",
      "requests be titled": "{ticket}: {title}",
    });
    const mine = { branch: "work/{ticket}", title: "{ticket}: {title}" };
    expect(await pulls({}, own.ask)).toMatchObject(mine);
    expect(await pulls({ branchName: mine.branch, pullTitle: mine.title })).toMatchObject(mine);
  });

  it("drops the old agent's model when the agent changes", async () => {
    const dir = await checkout({ ".ash/config.yml": "agent: { model: sonnet, version: 1.0.0 }\n" });
    const { ask } = person({
      "coding agent should": "opencode",
      "models should": "own",
      "Which model?": "qwen",
    });
    const config = parseConfig(await (await init(dir, {}, { ask })).read("config.yml"));
    expect(config.agent).toMatchObject({ provider: "opencode", model: "qwen" });
    expect(config.agent.version).not.toBe("1.0.0");
  });

  it("writes nothing when someone stops or says no", async () => {
    const dir = await checkout();
    const no = await init(dir, {}, { ask: person({ "Write the .ash": false }).ask });
    const { ask } = person();
    ask.select = () => Promise.reject(new Cancelled("Stopped."));
    const stopped = await init(dir, {}, { ask });
    for (const r of [no, stopped]) {
      expect(r.ok).toBe(false);
      expect(r.out).toContain("Nothing was written");
      expect(r.labelled).toEqual([]);
    }
    await expect(stat(join(dir, ".ash"))).rejects.toThrow();
  });

  it("refuses a secret typed as an answer", async () => {
    const { ask } = person({ "project is healthy": "GH=ghp_abcdefgh1234 make" });
    await expect(init(await checkout(), {}, { ask })).rejects.toThrow("looks like a secret");
  });

  it("makes a private file for missing secrets, and never opens one that is there", async () => {
    const r = await init(await checkout(), {}, { ask: person().ask });
    const file = join(r.home, "secrets.env");
    expect(await readFile(file, "utf8")).toContain("export CLAUDE_CODE_OAUTH_TOKEN=''");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(r.out).toContain(file);

    await writeFile(file, "export GITLAB_TOKEN='kept'\n");
    const again = await init(
      await checkout(),
      {},
      {
        ask: person().ask,
        env: { ASH_HOME: r.home },
      },
    );
    expect(await readFile(file, "utf8")).toBe("export GITLAB_TOKEN='kept'\n");
    expect(again.out).not.toContain("kept'");

    const set = await init(
      await checkout(),
      {},
      {
        ask: person().ask,
        env: { CLAUDE_CODE_OAUTH_TOKEN: "very-secret-value" },
      },
    );
    expect(set.out).not.toContain("Secrets this terminal");
    expect(set.out).not.toContain("very-secret-value");
  });
});

describe("the wizard's parts", () => {
  it("reads a project from a remote's address", () => {
    const name = (url: string, own?: string) => {
      const p = projectFromRemote(url, own);
      return p && projectName(p);
    };
    expect(name("git@github.com:acme/shop.git")).toBe("acme/shop");
    expect(name("https://someone:pw@github.com/acme/shop")).toBe("acme/shop");
    expect(name("ssh://git@gitlab.com/a/b/c.git")).toBe("gitlab:a/b/c");
    expect(name("git@git.example.com:a/b.git", "https://git.example.com")).toBe("gitlab:a/b");
    expect(name("git@git.example.com:a/b.git")).toBeUndefined();
    expect(name("git@bitbucket.org:acme/shop.git")).toBe("bitbucket:acme/shop");
    expect(name("git@ssh.bitbucket.org:acme/shop.git")).toBe("bitbucket:acme/shop");
    expect(name("/srv/repos/shop.git")).toBeUndefined();
  });

  it("edits settings inside a config without losing the rest", () => {
    expect(
      editConfig("a: 1 # one\nagent:\n  model: x\n", [
        [["agent", "model"], undefined],
        [["b"], 2],
      ]),
    ).toBe("a: 1 # one\nagent: {}\nb: 2\n");
  });

  it("names the secrets each choice needs", () => {
    const names = (text: string, project?: ProjectSpec, env = {}) =>
      missingSecrets(parseConfig(text), project, env).map((s) => s.name);
    expect(names("")).toEqual(["CLAUDE_CODE_OAUTH_TOKEN"]);
    expect(names("", undefined, { ANTHROPIC_API_KEY: "k" })).toEqual([]);
    expect(names("agent: { provider: opencode, model: opencode/big }")).toEqual([
      "OPENCODE_API_KEY",
    ]);
    expect(names("agent: { provider: opencode, model: opencode/x-free }")).toEqual([]);
    expect(
      names("sandbox: claude-cloud", {
        forge: "gitlab",
        path: "a/b",
        tickets: { kind: "linear", key: "X" },
      }),
    ).toEqual(["ASH_ROUTINE_TOKEN", "GITLAB_TOKEN", "LINEAR_API_KEY"]);
    const jira: ProjectSpec = {
      forge: "github",
      path: "a/b",
      tickets: { kind: "jira", key: "X" },
    };
    expect(names("", jira, { ANTHROPIC_API_KEY: "k", JIRA_EMAIL: "a@b.c" })).toEqual([
      "JIRA_URL",
      "JIRA_API_TOKEN",
    ]);
    const bitbucket: ProjectSpec = { ...jira, forge: "bitbucket" };
    expect(names("", bitbucket, { ANTHROPIC_API_KEY: "k", JIRA_EMAIL: "a@b.c" })).toEqual([
      "BITBUCKET_TOKEN",
      "JIRA_URL",
      "JIRA_API_TOKEN",
    ]);
    expect(looksSecret("npm test && npm run lint")).toBe(false);
  });
});
