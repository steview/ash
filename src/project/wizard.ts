import { access, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isMap, parseDocument } from "yaml";
import { openCodeModelProblem } from "../agents/opencode.js";
import { runtimeFor } from "../docker/docker.js";
import { parseProject, projectName, type ProjectSpec } from "../hosts/resolve.js";
import type { Exec } from "../util/exec.js";
import { readOptional, resolveConfig, type Config } from "./config.js";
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
import {
  CONFIG_TEMPLATE,
  defaultCheck,
  detectStacks,
  EXTENDS_HEADER,
  rootFiles,
  SHARED_HEADER,
  type InitFiles,
  type RootFiles,
} from "./init.js";
import type { Prompter } from "./prompter.js";
import { looksSecret } from "./secrets.js";
import { ROUTINE_TOKEN_ENV, ROUTINE_TOKEN_NAME, ROUTINE_TOKEN_NAME_RULE } from "../cloud/cloud.js";
import {
  allowedFiles,
  ashHomeOf,
  isShared,
  locate,
  notAllowed,
  SharedFileError,
  writtenPath,
} from "./shared.js";

const SANDBOXES = ["docker", "podman", "daytona", "claude-cloud"] as const;
const AGENTS = ["claude-code", "opencode"] as const;

/** Ready-made ways to name branches and pull requests. */
const NAMING = {
  ash: { branch: DEFAULT_BRANCH, title: DEFAULT_TITLE },
  conventional: { branch: "{type}/{key}-{slug}", title: "{type}: {title} ({ticket})" },
} as const;

/** An answer given on the command line. Its question isn't asked. */
export interface InitFlags {
  repo?: string;
  config?: string;
  containerfile?: string;
  check?: string;
  baseImage?: string;
  base?: string;
  sandbox?: string;
  routine?: string;
  routineTokenEnv?: string;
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
  /** The folder paths someone types start from. */
  cwd: string;
  /** False when the folder isn't in a git repository. */
  git: boolean;
  files: RootFiles;
  /** Stacks found in folders just below the root, when there is none at it. */
  below: { folder: string; stack: string }[];
  /** `.ash/config.yml` as it is, or a new one's text. */
  configText: string;
  /** The shared files the config names that nobody has allowed on this machine. */
  unallowed: { path: string; option: "--config" | "--containerfile" }[];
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
  /** The shared files the project now names, to allow on this machine. */
  shared: string[];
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
    host === "github.com"
      ? "github"
      : host === "gitlab.com" || host === own
        ? "gitlab"
        : host === "bitbucket.org" || host === "ssh.bitbucket.org"
          ? "bitbucket"
          : undefined;
  if (!forge) return undefined;
  try {
    return parseProject(`${forge}:${path}`);
  } catch {
    return undefined;
  }
}

/** The shared files a config's own text names. */
function sharedPaths(text: string): Facts["unallowed"] {
  const doc = parseDocument(text);
  return (
    [
      ["extends", "--config"],
      ["image", "--containerfile"],
    ] as const
  ).flatMap(([key, option]) => {
    const path: unknown = isMap(doc.contents) ? doc.get(key) : undefined;
    return typeof path === "string" && isShared(path) ? [{ path, option }] : [];
  });
}

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

export async function readFacts(dir: string, exec: Exec, env: NodeJS.ProcessEnv): Promise<Facts> {
  const top = await gitLine(exec, dir, ["rev-parse", "--show-toplevel"]);
  const root = top ?? resolve(dir);
  const files = await rootFiles(root);
  const old = await readOptional(join(root, ".ash", "config.yml"));
  const url = top ? await gitLine(exec, root, ["remote", "get-url", "origin"]) : undefined;
  const project = url ? projectFromRemote(url, env.GITLAB_URL) : undefined;
  const base = top ? await detectBase(exec, root, "main") : undefined;
  const allowed = await allowedFiles(ashHomeOf(env));
  return {
    root,
    cwd: resolve(dir),
    git: top !== undefined,
    files,
    below: detectStacks(files).length ? [] : await stacksBelow(root, [...files.keys()]),
    configText: old || CONFIG_TEMPLATE,
    unallowed: sharedPaths(old).filter(({ path }) => !allowed.has(locate(path, env))),
    ...(project ? { project } : {}),
    ...(base ? { base } : {}),
  };
}

async function stacksBelow(root: string, names: readonly string[]): Promise<Facts["below"]> {
  const found = await Promise.all(
    names
      .filter((n) => !n.startsWith(".") && n !== "node_modules")
      .sort()
      .map(async (folder) => {
        const inside = new Set(await readdir(join(root, folder)).catch(() => []));
        return detectStacks(inside).map((s) => ({ folder, stack: s.name }));
      }),
  );
  return found.flat();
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
  // One that never had anything but comments has nothing to take out.
  if (doc.contents === null) return text;
  // A document with nothing left in it but comments prints as an empty map.
  return isMap(doc.contents) && !doc.contents.items.length
    ? doc.toString().replace(/^\{\}\n?/m, "")
    : doc.toString();
}

/** Settings that are about one project, so they don't go in a config several share. */
const PROJECT_ONLY = ["extends", "base", "check", "services", "mutation", "screenshots", "cloud"];

/** Splits one project's config into one to share and what stays with the project. */
export function splitConfig(text: string, path: string): { shared: string; own: string } {
  const doc = parseDocument(text);
  const settings = (doc.toJS() ?? {}) as Record<string, unknown>;
  const { image } = settings;
  const stays = [
    ...PROJECT_ONLY,
    ...(typeof image === "string" && !isShared(image) ? ["image"] : []),
  ].filter((key) => key !== "extends" && key in settings);
  const rest = editConfig(
    text,
    [...stays, "extends"].map((key) => [[key], undefined] as const),
  );
  const opening = CONFIG_TEMPLATE.split("\n#\n")[0] ?? "";
  return {
    shared: `${SHARED_HEADER}${rest.startsWith(opening) ? rest.slice(opening.length + 1) : rest}`,
    own: editConfig(EXTENDS_HEADER, [
      [["extends"], path],
      ...stays.map((key) => [[key], settings[key]] as const),
    ]),
  };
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
  // Without the value, in case it is the token itself.
  if (flags.routineTokenEnv !== undefined && !ROUTINE_TOKEN_NAME.test(flags.routineTokenEnv))
    throw new Error(
      `--routine-token-env takes a variable's name, which ${ROUTINE_TOKEN_NAME_RULE}`,
    );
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
  const changes: Change[] = [];
  const set = (path: readonly string[], value: unknown, before: unknown): void => {
    if (value !== before) changes.push([path, value]);
  };
  const textFrom =
    (who: Prompter | undefined): Prompter["text"] =>
    async (message, opts) =>
      who
        ? who.text(message, {
            ...opts,
            validate: (v) => (looksSecret(v) ? SECRET_HERE : opts?.validate?.(v)),
          })
        : (opts?.initial ?? "");
  const text = textFrom(ask);

  // Where the code and tickets are.
  let project = flags.repo ? parseProject(flags.repo) : facts.project;
  if (ask && !flags.repo) {
    const name = await text("Which project is this? Leave it empty if it isn't on a host yet", {
      placeholder: "owner/name, gitlab:group/name or bitbucket:workspace/name",
      ...(project ? { initial: projectName(project) } : {}),
      validate: (v) => (v ? problemWith(() => parseProject(v)) : undefined),
    });
    project = name ? parseProject(name) : undefined;
    if (project && !project.tickets) {
      const own = { github: "GitHub", gitlab: "GitLab", bitbucket: undefined }[project.forge];
      const where = await ask.select(
        "Where do its tickets live?",
        [
          ...(own ? [{ value: "own", label: `${own} issues` }] : []),
          { value: "linear", label: "Linear" },
          { value: "jira", label: "Jira" },
          { value: "files", label: "Markdown files on this machine" },
        ],
        own ? "own" : "jira",
      );
      if (where !== "own") {
        const code = projectName(project);
        const team = await text(
          {
            jira: "What is the Jira project's key?",
            linear: "What is the Linear team's key?",
            files: "Which folder is their backlog folder in?",
          }[where] ?? "",
          {
            placeholder:
              where === "files"
                ? "such as . or plans/online-orders"
                : "the letters before a ticket's number, such as ABC",
            validate: (v) => problemWith(() => parseProject(`${code}@${where}:${v}`)),
          },
        );
        project = parseProject(`${code}@${where}:${team}`);
      }
    }
  }

  // Files it shares with other projects.
  const allow: string[] = [];
  for (const { path, option } of facts.unallowed) {
    // The flag says what to use in its place, or allows it by naming it.
    if (option === "--config" ? flags.config : flags.containerfile) allow.push(path);
    else if (
      await ask?.confirm(
        `This project uses ${path}, a file outside it. May Ash use that file on this machine?`,
        false,
      )
    )
      allow.push(path);
    else throw notAllowed(path, option);
  }
  /** A path as the config should have it. */
  const written = (typed: string): string => writtenPath(typed, facts.cwd, facts.root, env);
  const outside = (typed: string): string | undefined =>
    typed && isShared(written(typed))
      ? undefined
      : "Give a path outside this project, such as ~/Code/suite/ash.yml";
  const place = async (
    message: string,
    here: string,
    now: string | undefined,
    placeholder: string,
  ): Promise<string | undefined> =>
    (await ask?.select(
      message,
      [
        { value: "own", label: here },
        { value: "shared", label: "In a file that several projects share" },
      ],
      now ? "shared" : "own",
    )) === "shared"
      ? written(
          await text("What is that file's path? Ash makes it if it isn't there", {
            placeholder,
            ...(now ? { initial: now } : {}),
            validate: outside,
          }),
        )
      : undefined;

  const extended = sharedPaths(facts.configText).find((p) => p.option === "--config")?.path;
  if (flags.config !== undefined && outside(flags.config))
    throw new Error("--config must be a path outside the project, for several projects to share");
  const from = flags.config
    ? written(flags.config)
    : ask
      ? await place(
          "Where should Ash's settings for this project be kept?",
          "In this project, in .ash/config.yml",
          extended,
          "such as ~/Code/suite/ash.yml",
        )
      : extended;
  const creates = from !== undefined && !(await exists(locate(from, env)));
  if (creates && from === extended && !flags.config && !ask)
    throw new Error(
      `The project uses ${from}, which isn't on this machine. Put it there, or name it with --config to make a new one.`,
    );
  // Without a shared config to read yet, the project's own settings are where to start.
  let start = facts.configText;
  if (from !== extended || creates)
    start = editConfig(start, [[["extends"], creates ? undefined : from]]);
  if (from) allow.push(from);
  const read = (config: string): ReturnType<typeof resolveConfig> =>
    resolveConfig(config, { env, allow }).catch((err: unknown) => {
      if (err instanceof SharedFileError) throw err;
      throw new Error(
        `.ash/config.yml is invalid, so ash init left it alone: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    });
  const { config: old, settings } = await read(start);

  // Settings taken as they are from a shared config aren't asked about, only what is the project's own.
  const asIs =
    ask !== undefined &&
    from !== undefined &&
    !creates &&
    (await ask.confirm(`Use the settings in ${from} as they are?`, true));
  const tune = asIs ? undefined : ask;
  const tuneText = textFrom(tune);

  const base =
    flags.base ??
    (await tuneText("Which branch should Ash work from?", {
      initial: ("base" in settings ? undefined : facts.base) ?? old.base,
      validate: (v) => (/^\S+$/.test(v) ? undefined : "Name a branch"),
    }));
  set(["base"], base, old.base);

  // The image to work in and the check.
  const files: InitFiles = {};
  const stack = detectStacks(facts.files)[0];
  let { image } = old;
  if (flags.containerfile) image = written(flags.containerfile);
  else if (ask && !(asIs && "image" in settings)) {
    const now = isShared(image) ? image : undefined;
    const own = now ? ".ash/Containerfile" : image;
    image =
      (await place(
        "Where should the Dockerfile for the containers agents work in be?",
        `In this project, in ${own}`,
        now,
        "such as ~/Code/suite/Containerfile",
      )) ?? own;
  }
  if (isShared(image)) allow.push(image);
  set(["image"], image, old.image);
  files.image = image;
  const imageExists = await exists(isShared(image) ? locate(image, env) : join(facts.root, image));
  if (flags.baseImage) files.baseImage = flags.baseImage;
  else if (ask && !stack && !imageExists) {
    const image = await text("Which container image has the tools to build and test this?", {
      placeholder: "such as docker.io/library/elixir:1.18, or leave it empty to fill in later",
      validate: (v) => (/^\S*$/.test(v) ? undefined : "Give one image's name"),
    });
    if (image) files.baseImage = image;
  }
  if (flags.check) files.check = flags.check;
  else if (ask && !(await exists(join(facts.root, old.check)))) {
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
  if (tune && !flags.sandbox) {
    const running = async (name: "docker" | "podman"): Promise<boolean> => {
      const r = runtimeFor(name);
      const v = await exec(r.bin, ["version", "--format", r.versionFormat]).catch(() => undefined);
      return v?.code === 0;
    };
    const [docker, podman] = await Promise.all([running("docker"), running("podman")]);
    const hint = (up: boolean): string => (up ? "running here" : "not running here");
    sandbox = await tune.select(
      "Where should agents run?",
      [
        {
          value: "docker",
          label: "Docker, OrbStack, Docker Desktop or Colima",
          hint: hint(docker),
        },
        { value: "podman", label: "Podman", hint: hint(podman) },
        {
          value: "daytona",
          label: "A sandbox in Daytona, for each run",
          hint: "needs an account there, which pays for use",
        },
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
  for (const [flag, value] of [
    ["--routine", flags.routine],
    ["--routine-token-env", flags.routineTokenEnv],
  ])
    if (value && !cloud) throw new Error(`${flag ?? ""} is only for --sandbox claude-cloud`);
  if (cloud) {
    const routine =
      flags.routine ??
      (await text("What is the routine's API trigger id?", {
        placeholder: "trig_…, or leave it empty and run ash cloud-setup afterwards",
        ...(old.cloud.routine ? { initial: old.cloud.routine } : {}),
        validate: (v) => (!v || /^trig_[A-Za-z0-9]+$/.test(v) ? undefined : "It starts with trig_"),
      }));
    set(["cloud", "routine"], routine || undefined, old.cloud.routine);
    const tokenEnv =
      flags.routineTokenEnv ??
      (await text(
        "Which environment variable will hold the routine's token? Each routine has its own token",
        {
          initial: old.cloud.token_env ?? ROUTINE_TOKEN_ENV,
          validate: (v) =>
            !v || ROUTINE_TOKEN_NAME.test(v) ? undefined : `It ${ROUTINE_TOKEN_NAME_RULE}`,
        },
      ));
    set(
      ["cloud", "token_env"],
      tokenEnv || ROUTINE_TOKEN_ENV,
      old.cloud.token_env ?? ROUTINE_TOKEN_ENV,
    );
  }

  const agent = flags.agent
    ? oneOf("--agent", flags.agent, AGENTS)
    : tune && !cloud && !flags.endpoint && old.agent.provider !== "script"
      ? await tune.select(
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
  let gateway = false;
  if (agent === "opencode") {
    let url = flags.endpoint ?? was?.endpoint?.url;
    if (tune && !flags.endpoint) {
      const server = await tune.select(
        "Which models should OpenCode use?",
        [
          { value: "gateway", label: "OpenCode's gateway", hint: "some are free" },
          { value: "own", label: "My own model server", hint: "such as Ollama or LM Studio" },
        ],
        url ? "own" : "gateway",
      );
      url =
        server === "own"
          ? await tuneText("What is the server's address?", {
              initial: url ?? "http://localhost:11434/v1",
              validate: (v) =>
                /^https?:\/\/[^\s@?#]+$/.test(v)
                  ? undefined
                  : "Give an http:// or https:// address, with no sign-in in it",
            })
          : undefined;
    }
    gateway = !url;
    const context = flags.context ? Number(flags.context) : was?.endpoint?.context;
    if (flags.context && !url) throw new Error("--context is only for --endpoint");
    set(["agent", "endpoint", "url"], url, was?.endpoint?.url);
    if (!url && was?.endpoint) changes.push([["agent", "endpoint"], undefined]);
    if (url && context) set(["agent", "endpoint", "context"], context, was?.endpoint?.context);
    const endpoint = url ? { url, context: context ?? 32_768 } : undefined;
    if (tune && !flags.model)
      model = await tuneText("Which model?", {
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
      (tune
        ? await tune.confirm(
            "Should Ash show you a plan to approve before it builds?",
            old.plan_review,
          )
        : old.plan_review),
    old.plan_review,
  );

  // Who commits are from.
  let name = flags.commitName;
  let email = flags.commitEmail;
  // The shared settings may leave this to each machine, and it can become public.
  const settled = asIs && old.commits.name && old.commits.email;
  if (ask && !settled && !name && !email && !(env[COMMIT_NAME_ENV] && env[COMMIT_EMAIL_ENV])) {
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
    (tune && !env[CREDIT_AGENT_ENV]
      ? await tune.confirm(
          "May the coding agent credit itself in commit messages?",
          old.commits.credit_agent,
        )
      : old.commits.credit_agent);
  set(["commits", "credit_agent"], credit, old.commits.credit_agent);

  // What branches and pull requests are called.
  let { branch, title } = old.pulls;
  if (tune && !flags.branchName && !flags.pullTitle) {
    const now = Object.entries(NAMING).find(([, n]) => n.branch === branch && n.title === title);
    const style = await tune.select(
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
      branch = await tuneText(
        "How should branches be named? Use {key}, {ticket}, {slug} and {type}",
        {
          initial: branch,
          validate: branchProblem,
        },
      );
      title = await tuneText(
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
    // In files, a label is only a word.
    project.tickets?.kind !== "files" &&
    (flags.labels ??
      (ask
        ? await ask.confirm(
            `Add Ash's labels to ${projectName(project)} now? You start a ticket with one`,
            true,
          )
        : flags.repo !== undefined));

  const edited = editConfig(start, changes);
  const { config } = await read(edited);
  if (gateway && config.agent.endpoint)
    throw new Error(
      `${from ?? "The shared config"} sets a model server for OpenCode, and a project can't unset it. Use that server, or another shared config.`,
    );
  let configText = edited;
  if (creates && from) {
    const { shared, own } = splitConfig(edited, from);
    files.sharedConfig = { path: from, text: shared };
    configText = own;
  }
  return {
    files,
    configText,
    config,
    shared: sharedPaths(configText).map((p) => p.path),
    labels,
    ...(project ? { project } : {}),
  };
}
