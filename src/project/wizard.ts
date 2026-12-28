import { access, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseDocument } from "yaml";
import { openCodeModelProblem } from "../agents/opencode.js";
import { runtimeFor } from "../docker/docker.js";
import { parseProject, projectName, type ProjectSpec } from "../hosts/resolve.js";
import type { Exec } from "../util/exec.js";
import { parseConfig, readOptional, type Config } from "./config.js";
import { branchProblem, DEFAULT_BRANCH, DEFAULT_TITLE, titleProblem } from "./conventions.js";
import {
  chosenIdentity,
  COMMIT_EMAIL,
  COMMIT_EMAIL_ENV,
  COMMIT_NAME,
  COMMIT_NAME_ENV,
  commitIdentity,
  CREDIT_AGENT_ENV,
} from "./identity.js";
import { CONFIG_TEMPLATE, defaultCheck, detectStacks, type InitFiles } from "./init.js";
import type { Prompter } from "./prompter.js";
import { looksSecret } from "./secrets.js";

const SANDBOXES = ["docker", "podman", "claude-cloud"] as const;
const AGENTS = ["claude-code", "opencode"] as const;

/** Ready-made ways to name branches and pull requests. */
const NAMING = {
  ash: { branch: DEFAULT_BRANCH, title: DEFAULT_TITLE },
  conventional: { branch: "{type}/{key}-{slug}", title: "{type}: {title} ({ticket})" },
} as const;

/** An answer given on the command line. Its question isn't asked. */
export interface InitFlags {
  repo?: string;
  check?: string;
  baseImage?: string;
  base?: string;
  sandbox?: string;
  routine?: string;
  agent?: string;
  model?: string;
  endpoint?: string;
  context?: string;
  planReview?: boolean;
  commitName?: string;
  commitEmail?: string;
  creditAgent?: boolean;
  branchName?: string;
  pullTitle?: string;
  labels?: boolean;
}

/** What the wizard can see before it asks anything. */
export interface Facts {
  /** The checkout's root, where `.ash/` goes. */
  root: string;
  /** False when the folder isn't in a git repository. */
  git: boolean;
  files: ReadonlySet<string>;
  /** `.ash/config.yml` as it is, or a new one's text. */
  configText: string;
  config: Config;
  checkExists: boolean;
  imageExists: boolean;
  /** The project `origin` points at. */
  project?: ProjectSpec;
  /** The base branch, where git can tell and the config doesn't say. */
  base?: string;
}

/** A setting to write into the config. `undefined` takes it out. */
export type Change = readonly [path: readonly string[], value: unknown];

export interface Plan {
  project?: ProjectSpec;
  files: InitFiles;
  /** The new config's text. */
  configText: string;
  config: Config;
  /** Whether to create Ash's labels on the project's tracker. */
  labels: boolean;
}

/** Git's answer, or undefined if git isn't there or says no. */
async function gitLine(exec: Exec, cwd: string, args: string[]): Promise<string | undefined> {
  const r = await exec("git", args, { cwd }).catch(() => undefined);
  return r?.code === 0 ? r.stdout.trim() || undefined : undefined;
}

/** The project a git remote's address names, if it is on a host Ash works with. */
export function projectFromRemote(url: string, gitlabUrl?: string): ProjectSpec | undefined {
  const scp = /^(?:[^@/]+@)?([^:/]+):(?!\/)(.+)$/.exec(url);
  let host: string;
  let path: string;
  if (scp?.[1] && scp[2]) [host, path] = [scp[1], scp[2]];
  else if (URL.canParse(url)) ({ hostname: host, pathname: path } = new URL(url));
  else return undefined;
  path = path.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
  const own = gitlabUrl && URL.canParse(gitlabUrl) ? new URL(gitlabUrl).hostname : undefined;
  const forge =
    host === "github.com" ? "github" : host === "gitlab.com" || host === own ? "gitlab" : undefined;
  if (!forge) return undefined;
  try {
    return parseProject(`${forge}:${path}`);
  } catch {
    return undefined;
  }
}

export async function readFacts(dir: string, exec: Exec, env: NodeJS.ProcessEnv): Promise<Facts> {
  const top = await gitLine(exec, dir, ["rev-parse", "--show-toplevel"]);
  const root = top ?? resolve(dir);
  const files = new Set(await readdir(root));
  const there = (path: string): Promise<boolean> =>
    access(join(root, path)).then(
      () => true,
      () => false,
    );
  const old = await readOptional(join(root, ".ash", "config.yml"));
  let config: Config;
  try {
    config = parseConfig(old);
  } catch (err) {
    throw new Error(
      `.ash/config.yml is invalid, so ash init left it alone: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  const url = top ? await gitLine(exec, root, ["remote", "get-url", "origin"]) : undefined;
  const project = url ? projectFromRemote(url, env.GITLAB_URL) : undefined;
  const base =
    top && !parseDocument(old).has("base") ? await detectBase(exec, root, config.base) : undefined;
  return {
    root,
    git: top !== undefined,
    files,
    configText: old || CONFIG_TEMPLATE,
    config,
    checkExists: await there(config.check),
    imageExists: await there(config.image),
    ...(project ? { project } : {}),
    ...(base ? { base } : {}),
  };
}

/** The remote's default branch, else the branch in use when the usual one doesn't exist. */
async function detectBase(exec: Exec, root: string, usual: string): Promise<string | undefined> {
  const head = await gitLine(exec, root, [
    "symbolic-ref",
    "--quiet",
    "--short",
    "refs/remotes/origin/HEAD",
  ]);
  if (head?.startsWith("origin/")) return head.slice("origin/".length);
  if (await gitLine(exec, root, ["branch", "--all", "--list", usual, `origin/${usual}`]))
    return undefined;
  return gitLine(exec, root, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
}

/** Changes settings in a config's text, keeping its comments and everything else in it. */
export function editConfig(text: string, changes: readonly Change[]): string {
  if (!changes.length) return text;
  const doc = parseDocument(text);
  for (const [path, value] of changes) {
    if (value !== undefined) doc.setIn(path, value);
    else if (doc.hasIn(path)) doc.deleteIn(path);
  }
  return doc.toString();
}

function oneOf<T extends string>(flag: string, value: string, allowed: readonly T[]): T {
  const found = allowed.find((a) => a === value);
  if (!found) throw new Error(`${flag} must be ${allowed.join(", ")}: got "${value}"`);
  return found;
}

const problemWith = (parse: () => unknown): string | undefined => {
  try {
    parse();
    return undefined;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
};

const SECRET_HERE =
  "That looks like a secret. Nothing here takes one: ash init says where secrets go at the end";

/** Refuses flags that are wrong or don't fit together, before anything is asked or written. */
function checkFlags(flags: InitFlags): void {
  for (const value of Object.values(flags))
    if (typeof value === "string" && looksSecret(value))
      throw new Error(`${SECRET_HERE}. It may be in your shell's history now, so replace it.`);
  if (flags.sandbox) oneOf("--sandbox", flags.sandbox, SANDBOXES);
  if (flags.agent) oneOf("--agent", flags.agent, AGENTS);
  if (flags.repo) parseProject(flags.repo);
  if (flags.context !== undefined && !/^\d+$/.test(flags.context))
    throw new Error("--context must be a number of tokens");
  if (flags.commitName !== undefined && !COMMIT_NAME.test(flags.commitName))
    throw new Error("--commit-name isn't a name git can use");
  if (flags.commitEmail !== undefined && !COMMIT_EMAIL.test(flags.commitEmail))
    throw new Error("--commit-email isn't an email address");
  for (const [flag, problem] of [
    ["--branch-name", flags.branchName && branchProblem(flags.branchName)],
    ["--pull-title", flags.pullTitle && titleProblem(flags.pullTitle)],
  ])
    if (problem) throw new Error(`${flag ?? ""} ${problem}`);
  if (flags.baseImage !== undefined && !/^\S+$/.test(flags.baseImage))
    throw new Error("--base-image must be an image's name");
}

/**
 * Works out how to set a project up: a flag answers its question, `ask` asks
 * the rest, and without `ask` they keep the project's setting or Ash's default.
 * Reads the machine, but writes nothing.
 */
export async function planSetup(
  facts: Facts,
  flags: InitFlags,
  exec: Exec,
  env: NodeJS.ProcessEnv,
  ask?: Prompter,
): Promise<Plan> {
  checkFlags(flags);
  const old = facts.config;
  const changes: Change[] = [];
  const set = (path: readonly string[], value: unknown, before: unknown): void => {
    if (value !== before) changes.push([path, value]);
  };
  const text: Prompter["text"] = async (message, opts) =>
    ask
      ? ask.text(message, {
          ...opts,
          validate: (v) => (looksSecret(v) ? SECRET_HERE : opts?.validate?.(v)),
        })
      : (opts?.initial ?? "");

  // Where the code and tickets are.
  let project = flags.repo ? parseProject(flags.repo) : facts.project;
  if (ask && !flags.repo) {
    const name = await text("Which project is this? Leave it empty if it isn't on a host yet", {
      placeholder: "owner/name, or gitlab:group/name",
      ...(project ? { initial: projectName(project) } : {}),
      validate: (v) => (v ? problemWith(() => parseProject(v)) : undefined),
    });
    project = name ? parseProject(name) : undefined;
    if (project && !project.linearTeam) {
      const own = project.forge === "github" ? "GitHub" : "GitLab";
      const where = await ask.select(
        "Where do its tickets live?",
        [
          { value: "own", label: `${own} issues` },
          { value: "linear", label: "Linear" },
        ],
        "own",
      );
      if (where === "linear") {
        const code = projectName(project);
        const team = await text("What is the Linear team's key?", {
          placeholder: "the letters before a ticket's number, such as ABC",
          validate: (v) => problemWith(() => parseProject(`${code}@linear:${v}`)),
        });
        project = parseProject(`${code}@linear:${team}`);
      }
    }
  }

  const base =
    flags.base ??
    (await text("Which branch should Ash work from?", {
      initial: facts.base ?? old.base,
      validate: (v) => (/^\S+$/.test(v) ? undefined : "Name a branch"),
    }));
  set(["base"], base, old.base);

  // The image to work in and the check.
  const files: InitFiles = {};
  const stack = detectStacks(facts.files)[0];
  if (flags.baseImage) files.baseImage = flags.baseImage;
  else if (ask && !stack && !facts.imageExists) {
    const image = await text("Which container image has the tools to build and test this?", {
      placeholder: "such as docker.io/library/elixir:1.18, or leave it empty to fill in later",
      validate: (v) => (/^\S*$/.test(v) ? undefined : "Give one image's name"),
    });
    if (image) files.baseImage = image;
  }
  if (flags.check) files.check = flags.check;
  else if (ask && !facts.checkExists) {
    const usual = stack ? defaultCheck(stack, facts.files) : "";
    const check = await text(
      "Which command says whether the project is healthy, as your CI does?",
      {
        ...(usual
          ? { initial: usual }
          : { placeholder: "such as make test, or leave it empty to fill in later" }),
      },
    );
    if (check && check !== usual) files.check = check;
  }

  // Where agents run, and which.
  let sandbox = flags.sandbox ? oneOf("--sandbox", flags.sandbox, SANDBOXES) : old.sandbox;
  if (ask && !flags.sandbox) {
    const running = async (name: "docker" | "podman"): Promise<boolean> => {
      const r = runtimeFor(name);
      const v = await exec(r.bin, ["version", "--format", r.versionFormat]).catch(() => undefined);
      return v?.code === 0;
    };
    const [docker, podman] = await Promise.all([running("docker"), running("podman")]);
    const hint = (up: boolean): string => (up ? "running here" : "not running here");
    sandbox = await ask.select(
      "Where should agents run?",
      [
        {
          value: "docker",
          label: "Docker, OrbStack, Docker Desktop or Colima",
          hint: hint(docker),
        },
        { value: "podman", label: "Podman", hint: hint(podman) },
        {
          value: "claude-cloud",
          label: "Claude Code cloud sessions",
          hint: "needs a routine, and a Claude subscription",
        },
      ],
      sandbox === "docker" && !docker && podman ? "podman" : sandbox,
    );
  }
  set(["sandbox"], sandbox, old.sandbox);
  const cloud = sandbox === "claude-cloud";
  if (flags.routine && !cloud) throw new Error("--routine is only for --sandbox claude-cloud");
  if (cloud) {
    const routine =
      flags.routine ??
      (await text("What is the routine's API trigger id?", {
        placeholder: "trig_…, or leave it empty until you've made the routine",
        ...(old.cloud.routine ? { initial: old.cloud.routine } : {}),
        validate: (v) => (!v || /^trig_[A-Za-z0-9]+$/.test(v) ? undefined : "It starts with trig_"),
      }));
    set(["cloud", "routine"], routine || undefined, old.cloud.routine);
  }

  const agent = flags.agent
    ? oneOf("--agent", flags.agent, AGENTS)
    : ask && !cloud && !flags.endpoint && old.agent.provider !== "script"
      ? await ask.select(
          "Which coding agent should do the work?",
          [
            { value: "claude-code", label: "Claude Code" },
            {
              value: "opencode",
              label: "OpenCode",
              hint: "many models, or your own model server",
            },
          ],
          old.agent.provider,
        )
      : flags.endpoint
        ? "opencode"
        : old.agent.provider;
  if (cloud && agent !== "claude-code")
    throw new Error("Claude cloud sessions run Claude Code only: use --agent claude-code");
  if (agent !== "opencode" && (flags.endpoint || flags.context))
    throw new Error("--endpoint and --context are only for --agent opencode");
  const switched = agent !== old.agent.provider;
  set(["agent", "provider"], agent, old.agent.provider);
  // Another agent's model and version mean nothing to this one.
  if (switched)
    for (const key of ["model", "version", "endpoint"]) changes.push([["agent", key], undefined]);
  const was = switched ? undefined : old.agent;
  let model = flags.model ?? was?.model;
  if (agent === "opencode") {
    let url = flags.endpoint ?? was?.endpoint?.url;
    if (ask && !flags.endpoint) {
      const server = await ask.select(
        "Which models should OpenCode use?",
        [
          { value: "gateway", label: "OpenCode's gateway", hint: "some are free" },
          { value: "own", label: "My own model server", hint: "such as Ollama or LM Studio" },
        ],
        url ? "own" : "gateway",
      );
      url =
        server === "own"
          ? await text("What is the server's address?", {
              initial: url ?? "http://localhost:11434/v1",
              validate: (v) =>
                /^https?:\/\/[^\s@?#]+$/.test(v)
                  ? undefined
                  : "Give an http:// or https:// address, with no sign-in in it",
            })
          : undefined;
    }
    const context = flags.context ? Number(flags.context) : was?.endpoint?.context;
    if (flags.context && !url) throw new Error("--context is only for --endpoint");
    set(["agent", "endpoint", "url"], url, was?.endpoint?.url);
    if (!url && was?.endpoint) changes.push([["agent", "endpoint"], undefined]);
    if (url && context) set(["agent", "endpoint", "context"], context, was?.endpoint?.context);
    const endpoint = url ? { url, context: context ?? 32_768 } : undefined;
    if (ask && !flags.model)
      model = await text("Which model?", {
        placeholder: endpoint ? "the server's own name for it" : "opencode/<model>",
        ...(model ? { initial: model } : {}),
        validate: (v) => openCodeModelProblem(v || undefined, endpoint),
      });
    const problem = openCodeModelProblem(model, endpoint);
    if (problem) throw new Error(`${problem}${flags.model ? "" : ", with --model"}`);
  }
  set(["agent", "model"], model, was?.model);

  set(
    ["plan_review"],
    flags.planReview ??
      (ask
        ? await ask.confirm(
            "Should Ash show you a plan to approve before it builds?",
            old.plan_review,
          )
        : old.plan_review),
    old.plan_review,
  );

  // Who commits are from.
  let name = flags.commitName;
  let email = flags.commitEmail;
  if (ask && !name && !email && !(env[COMMIT_NAME_ENV] && env[COMMIT_EMAIL_ENV])) {
    const now = await commitIdentity(exec, old.commits, env);
    const chosen = chosenIdentity(old.commits, env);
    const from = chosen.name && chosen.email ? "" : ", from this machine's git settings";
    const keep = await ask.confirm(
      `Ash's commits will be from ${now.name} <${now.email}>${from}. Is that right? Anyone who can see the repository can see it`,
      true,
    );
    if (!keep) {
      name = await text("What name should they be from?", {
        initial: now.name,
        validate: (v) => (COMMIT_NAME.test(v) ? undefined : "Git can't use that name"),
      });
      email = await text("And what email address?", {
        placeholder: "GitHub's noreply address keeps yours private",
        validate: (v) => (COMMIT_EMAIL.test(v) ? undefined : "That isn't an email address"),
      });
    }
  }
  if (name) set(["commits", "name"], name, old.commits.name);
  if (email) set(["commits", "email"], email, old.commits.email);
  const credit =
    flags.creditAgent ??
    (ask && !env[CREDIT_AGENT_ENV]
      ? await ask.confirm(
          "May the coding agent credit itself in commit messages?",
          old.commits.credit_agent,
        )
      : old.commits.credit_agent);
  set(["commits", "credit_agent"], credit, old.commits.credit_agent);

  // What branches and pull requests are called.
  let { branch, title } = old.pulls;
  if (ask && !flags.branchName && !flags.pullTitle) {
    const now = Object.entries(NAMING).find(([, n]) => n.branch === branch && n.title === title);
    const style = await ask.select(
      "How should branches and pull requests be named?",
      [
        { value: "ash", label: "ash/12-add-search and (#12) Add search" },
        {
          value: "conventional",
          label: "feat/12-add-search and feat: Add search (#12)",
          hint: "Conventional Commits",
        },
        { value: "own", label: "My own way" },
      ],
      now?.[0] ?? "own",
    );
    if (style === "ash" || style === "conventional") ({ branch, title } = NAMING[style]);
    else {
      branch = await text("How should branches be named? Use {key}, {ticket}, {slug} and {type}", {
        initial: branch,
        validate: branchProblem,
      });
      title = await text(
        "How should pull requests be titled? Use {ticket}, {key}, {title} and {type}",
        { initial: title, validate: titleProblem },
      );
    }
  }
  set(["pulls", "branch"], flags.branchName ?? branch, old.pulls.branch);
  set(["pulls", "title"], flags.pullTitle ?? title, old.pulls.title);

  if (flags.labels && !project) throw new Error("--labels needs --repo, to know where to add them");
  const labels =
    project !== undefined &&
    (flags.labels ??
      (ask
        ? await ask.confirm(
            `Add Ash's labels to ${projectName(project)} now? You start a ticket with one`,
            true,
          )
        : flags.repo !== undefined));

  const configText = editConfig(facts.configText, changes);
  return {
    files,
    configText,
    config: parseConfig(configText),
    labels,
    ...(project ? { project } : {}),
  };
}
