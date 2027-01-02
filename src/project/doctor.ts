import { access, constants, stat } from "node:fs/promises";
import { join } from "node:path";
import { stringify } from "yaml";
import { repoPath, type GitHub, type RepoRef } from "../github/client.js";
import { GitHubHost, LINKS_NOTE } from "../github/host.js";
import { LABEL_DEFINITIONS, LABELS } from "../hosts/labels.js";
import type { Hosts } from "../hosts/types.js";
import { runtimeFor } from "../docker/docker.js";
import { ENDPOINT_KEY_ENV, mayKeepCode, openCodeModelProblem } from "../agents/opencode.js";
import { ROUTINE_ID_ENV, routineOf } from "../cloud/cloud.js";
import { Daytona, DAYTONA_KEY_ENV, PERMISSIONS } from "../daytona/client.js";
import { whyNotHosted } from "../daytona/fit.js";
import { PREFIX } from "../daytona/machine.js";
import type { Exec } from "../util/exec.js";
import { HostError } from "../util/retry.js";
import { branchFor, pullTitle } from "./conventions.js";
import {
  agentSettings,
  loadConfig,
  ROLES,
  type BoardSettings,
  type Config,
  type Endpoint,
} from "./config.js";
import { chosenIdentity, commitIdentity, creditsAgent } from "./identity.js";
import { loadServices } from "./services.js";
import { isShared, locate, SharedFileError } from "./shared.js";

/** One line of `ash doctor`: what was checked, how it went, and what to do about it. */
export interface Finding {
  status: "ok" | "warn" | "fail";
  what: string;
  fix?: string;
}

export interface DoctorInput {
  exec: Exec;
  env: NodeJS.ProcessEnv;
  nodeVersion: string;
  /** A checkout of the project, to check its `.ash/` folder. */
  dir?: string;
  /** The GitHub client, or the reason there isn't one. Left out when no GitHub project is checked. */
  gh?: GitHub | Error;
  repo?: RepoRef;
  /**
   * Set when Ash signs in to GitHub as an App: its bot login, and what its
   * installation on `repo` may do. `gh` then holds installation tokens.
   */
  app?: { bot: string; permissions?: Record<string, string> };
  /**
   * A project on GitLab, Bitbucket or Azure DevOps, or with tickets in Linear or Jira, signed in, or the reason
   * it couldn't be. GitHub projects are checked through `gh` and `repo`.
   */
  hosts?: Hosts | Error;
  /** Reads the board the config names. Left out when there is no sign-in to try. */
  board?: (settings: BoardSettings) => Promise<string>;
}

export interface DoctorReport {
  findings: Finding[];
  /** Every setting in effect for the project, defaults included. */
  config?: Config;
}

const DAYTONA_DOCS = "https://github.com/steview/ash/blob/main/docs/daytona.md";

const MIN_NODE = [22, 13] as const;

/** Checks everything Ash needs, without changing anything. */
export async function doctor(input: DoctorInput): Promise<DoctorReport> {
  const findings: Finding[] = [];
  const add = (f: Finding): void => {
    findings.push(f);
  };

  const [major = 0, minor = 0] = input.nodeVersion.split(".").map(Number);
  add(
    major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1])
      ? { status: "ok", what: `Node ${input.nodeVersion}` }
      : {
          status: "fail",
          what: `Node ${input.nodeVersion} is too old`,
          fix: `install Node ${MIN_NODE.join(".")} or later`,
        },
  );

  const git = await input.exec("git", ["--version"]);
  add(
    git.code === 0
      ? { status: "ok", what: git.stdout.trim() }
      : { status: "fail", what: "git isn't installed", fix: "install git" },
  );

  if (input.gh) await checkGitHub({ ...input, gh: input.gh }, add);
  if (input.hosts) await checkHosts(input.hosts, add);

  let config: Config | undefined;
  if (input.dir) config = await checkProject(input.dir, input.env, add);

  if (config?.board && input.board) {
    await input.board(config.board).then(
      (what) => {
        add({ status: "ok", what });
      },
      (err: unknown) => {
        add({
          status: "fail",
          what: `Project board: ${(err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ")}`,
          fix: "see https://github.com/steview/ash/blob/main/docs/project-boards.md",
        });
      },
    );
  }

  if (config?.ci) await checkCi(config.base, input, add);

  const cloud = config?.sandbox === "claude-cloud";
  if (git.code === 0) await checkIdentity(config, input, add);
  if (config && cloud) checkCloud(config, input.env, add);
  const daytona = config?.sandbox === "daytona";
  if (config && daytona) await checkDaytona(config, input, add);
  if (!cloud && !daytona) {
    const runtime = runtimeFor(config?.sandbox === "podman" ? "podman" : "docker");
    const label = runtime.name === "podman" ? "Podman" : "Docker";
    const engine = await input
      .exec(runtime.bin, ["version", "--format", runtime.versionFormat])
      .catch(() => undefined);
    add(
      engine?.code === 0
        ? { status: "ok", what: `${label} ${engine.stdout.trim()} is running` }
        : {
            status: "fail",
            what: `${label} isn't reachable`,
            fix:
              runtime.name === "podman"
                ? "install Podman, start `podman machine` if you use one, and check `podman version` works"
                : "start Docker Engine, OrbStack, Docker Desktop or Colima, and check `docker version` works",
          },
    );
  }

  const providers = new Set(
    ROLES.map((r) => (config ? agentSettings(config, r).provider : "claude-code")),
  );
  if (providers.has("claude-code") && !cloud) {
    const name = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"].find((n) => input.env[n]);
    add(
      name
        ? { status: "ok", what: `Claude Code credentials are set (${name})` }
        : {
            status: "fail",
            what: "No Claude Code credentials",
            fix: "run `claude setup-token` and export CLAUDE_CODE_OAUTH_TOKEN, or export ANTHROPIC_API_KEY",
          },
    );
  }
  if (config && !cloud) await checkOpenCode(config, input.env, add);
  return config ? { findings, config } : { findings };
}

/** Whether Ash can follow the project's own CI. Without that it still works, so this only warns. */
async function checkCi(base: string, input: DoctorInput, add: (f: Finding) => void): Promise<void> {
  const { gh, repo, hosts } = input;
  const forge =
    hosts && !(hosts instanceof Error)
      ? hosts.forge
      : gh && repo && !(gh instanceof Error)
        ? new GitHubHost(gh, repo)
        : undefined;
  if (!forge) return;
  await forge.checkCi(base).then(
    () => {
      add({ status: "ok", what: `${forge.path}: the project's CI results can be read` });
    },
    (err: unknown) => {
      add({
        status: "warn",
        what: `${forge.path}: ${err instanceof Error ? err.message.replace(/\s+/g, " ") : String(err)}`,
        fix: "see https://github.com/steview/ash/blob/main/docs/pull-requests.md#when-the-projects-ci-fails, or set ci: false in .ash/config.yml",
      });
    },
  );
}

/** Whether Ash can run sandboxes in Daytona, and whether an earlier run left any. */
async function checkDaytona(
  config: Config,
  input: DoctorInput,
  add: (f: Finding) => void,
): Promise<void> {
  const why = whyNotHosted(config, input.env);
  if (why) {
    add({ status: "fail", what: why, fix: `see ${DAYTONA_DOCS}` });
    return;
  }
  const daytona = new Daytona(input.env[DAYTONA_KEY_ENV] ?? "", { waits: [] });
  try {
    const has = await daytona.permissions();
    const lacks = PERMISSIONS.filter((p) => !has.includes(p));
    if (lacks.length) {
      add({
        status: "warn",
        what: `${DAYTONA_KEY_ENV} doesn't seem to allow ${lacks.join(", ")}`,
        fix: `create a key with these permissions: ${PERMISSIONS.join(", ")}`,
      });
    } else add({ status: "ok", what: `Daytona accepts ${DAYTONA_KEY_ENV}` });
    // Runs that are under way have these too, so this only tells.
    const sandboxes = await daytona.search({ ash: "run" });
    const secrets = await daytona.secrets(PREFIX);
    if (sandboxes.length || secrets.length)
      add({
        status: "warn",
        what: `Daytona has ${String(sandboxes.length)} sandboxes and ${String(secrets.length)} secrets of Ash's`,
        fix: `if no run is under way, delete them at https://app.daytona.com: ${[...sandboxes.map((s) => s.id), ...secrets.map((s) => s.name)].join(", ")}`,
      });
  } catch (err) {
    const refused = err instanceof HostError && [401, 403].includes(err.status);
    const fix = refused ? `check ${DAYTONA_KEY_ENV}` : `see ${DAYTONA_DOCS}`;
    add({ status: "fail", what: message(err), fix });
  }
}

/** Who Ash's commits will be from, so an address nobody meant to publish shows up first. */
async function checkIdentity(
  config: Config | undefined,
  input: DoctorInput,
  add: (f: Finding) => void,
): Promise<void> {
  const commits = config?.commits ?? { credit_agent: true };
  try {
    const chosen = chosenIdentity(commits, input.env);
    const { name, email } = await commitIdentity(input.exec, commits, input.env);
    const from = chosen.name && chosen.email ? "" : ", partly or wholly from git's global settings";
    const credit = creditsAgent(commits, input.env) ? "" : ", with no credit to the agent";
    add({ status: "ok", what: `Commits are from ${name} <${email}>${from}${credit}` });
    if (config?.sandbox === "claude-cloud" && from)
      add({
        status: "warn",
        what: "Cloud sessions commit with their own git identity where none is chosen",
        fix: "set commits.name and commits.email in .ash/config.yml",
      });
  } catch (err) {
    add({ status: "fail", what: message(err), fix: "correct it, or unset it" });
  }
}

/** For roles that run OpenCode: its key, by name only, each model, and the project's own model servers. */
async function checkOpenCode(
  config: Config,
  env: NodeJS.ProcessEnv,
  add: (f: Finding) => void,
): Promise<void> {
  const all = ROLES.map((r) => agentSettings(config, r)).filter((s) => s.provider === "opencode");
  const own = new Map(
    all.flatMap((s) =>
      s.endpoint ? [[`${s.endpoint.url} ${s.model ?? ""}`, [s.endpoint, s.model]] as const] : [],
    ),
  );
  for (const [endpoint, model] of own.values()) add(await checkEndpoint(endpoint, model, env));
  const roles = all.filter((s) => !s.endpoint);
  if (!roles.length) return;
  add({
    status: "ok",
    what: env.OPENCODE_API_KEY
      ? "OpenCode credentials are set (OPENCODE_API_KEY)"
      : "OpenCode has no OPENCODE_API_KEY, so only its free models work",
  });
  for (const model of new Set(roles.map((s) => s.model))) {
    const problem = openCodeModelProblem(model);
    if (problem)
      add({
        status: "fail",
        what: problem,
        fix: "set the agent's or role's model in .ash/config.yml",
      });
    else if (model && mayKeepCode(model))
      add({
        status: "warn",
        what: `${model} is free, and its provider may keep or learn from your code`,
        fix: "check it on https://opencode.ai/docs/zen, or use a model that keeps nothing",
      });
  }
}

/** Whether a model server answers this machine and offers the model. */
async function checkEndpoint(
  endpoint: Endpoint,
  model: string | undefined,
  env: NodeJS.ProcessEnv,
): Promise<Finding> {
  const problem = openCodeModelProblem(model, endpoint);
  if (problem)
    return {
      status: "fail",
      what: problem,
      fix: "set the agent's or role's model in .ash/config.yml",
    };
  const key = env[ENDPOINT_KEY_ENV];
  try {
    const res = await fetch(`${endpoint.url.replace(/\/$/, "")}/models`, {
      headers: key ? { authorization: `Bearer ${key}` } : {},
      signal: AbortSignal.timeout(5000),
    });
    if (res.status === 401 || res.status === 403)
      return {
        status: "fail",
        what: `${endpoint.url} refused ${key ? `the key in ${ENDPOINT_KEY_ENV}` : "a request without a key"}`,
        fix: `export the server's key as ${ENDPOINT_KEY_ENV}`,
      };
    if (!res.ok) throw new Error(`HTTP ${String(res.status)}`);
    const list = (await res.json()) as { data?: { id?: string }[] | null };
    const names = (list.data ?? []).flatMap((m) => (m.id ? [m.id] : []));
    return names.includes(model ?? "")
      ? { status: "ok", what: `${endpoint.url} offers ${model ?? ""}` }
      : {
          status: "warn",
          what: `${endpoint.url} doesn't list ${model ?? ""}`,
          fix: names.length ? `it offers ${names.join(", ")}` : "load a model on the server first",
        };
  } catch (err) {
    return {
      status: "fail",
      what: `No model server answered at ${endpoint.url} (${err instanceof Error ? err.message : String(err)})`,
      fix: "start it, and include the API's path in the address, which is usually /v1",
    };
  }
}

/** Reads from a project that isn't all on GitHub, as a run would, to show the sign-in works. */
async function checkHosts(hosts: Hosts | Error, add: (f: Finding) => void): Promise<void> {
  if (hosts instanceof Error) {
    add({
      status: "fail",
      what: hosts.message,
      fix: "set GITLAB_TOKEN for GitLab, BITBUCKET_TOKEN for Bitbucket, AZURE_DEVOPS_TOKEN for Azure DevOps, LINEAR_API_KEY for Linear, and JIRA_URL, JIRA_EMAIL and JIRA_API_TOKEN for Jira. Tickets in files need none",
    });
    return;
  }
  const { tracker, forge } = hosts;
  const places: [string, () => Promise<unknown>][] = [
    [`${forge.path}: pull requests`, () => forge.openPulls()],
    [`${tracker.name}: tickets`, () => tracker.issuesWithLabel(LABELS.go)],
  ];
  for (const [what, read] of places) {
    try {
      await read();
      add({ status: "ok", what: `${what} can be read` });
    } catch (err) {
      add({
        status: "fail",
        what: `${what} can't be read: ${message(err)}`,
        fix: "check the name, and that the token or key can see it, or that the folder is there",
      });
      return;
    }
  }
  for (const [name, host] of [
    [forge.path, forge],
    [tracker.name, tracker],
  ] as const) {
    if (!host.checkAccess) continue;
    try {
      await host.checkAccess();
      add({
        status: "ok",
        what: name.startsWith("files:")
          ? `${name}: Ash can read and change every ticket`
          : `${name}: Ash's sign-in can do what a run needs`,
      });
    } catch (err) {
      add({ status: "fail", what: message(err), fix: "change it there, then try again" });
    }
  }
  await tracker.linksNote().then(
    (note) => {
      add({ status: "ok", what: `Links between tickets: ${note}` });
    },
    () => undefined,
  );
}

/** For `sandbox: claude-cloud`: the routine to fire and its token, by name only. */
function checkCloud(config: Config, env: NodeJS.ProcessEnv, add: (f: Finding) => void): void {
  const { id, tokenEnv, token } = routineOf(config.cloud, env);
  add(
    id
      ? { status: "ok", what: `Cloud sessions: routine ${id}` }
      : {
          status: "fail",
          what: "sandbox is claude-cloud, but no routine is set",
          fix: `run \`ash cloud-setup\` in the project's checkout, or set ${ROUTINE_ID_ENV} from the routine's API trigger`,
        },
  );
  add(
    token
      ? { status: "ok", what: `${tokenEnv} is set` }
      : {
          status: "fail",
          what: `${tokenEnv} isn't set`,
          fix: `run \`ash cloud-setup\` in the project's checkout to make and save one, or export it as ${tokenEnv} in this terminal`,
        },
  );
  add({
    status: "ok",
    what: config.cloud.container
      ? `Cloud sessions run the project's commands in ${config.image}`
      : `Cloud sessions use what their environment has installed, not ${config.image}`,
  });
}

async function checkGitHub(
  input: DoctorInput & { gh: GitHub | Error },
  add: (f: Finding) => void,
): Promise<void> {
  if (input.gh instanceof Error) {
    add({
      status: "fail",
      what: input.gh.message,
      fix: "run `gh auth login`, or set GITHUB_TOKEN",
    });
    return;
  }
  const gh = input.gh;
  if (input.app) {
    add({ status: "ok", what: `GitHub: signs in as the App ${input.app.bot}` });
  } else
    try {
      const user = await gh.get<{ login: string }>("/user");
      add({ status: "ok", what: `GitHub: signed in as ${user.login}` });
    } catch (err) {
      add({
        status: "fail",
        what: `GitHub refused the token: ${message(err)}`,
        fix: "run `gh auth login`, or set GITHUB_TOKEN to a working token",
      });
      return;
    }
  if (!input.repo) return;
  const name = `${input.repo.owner}/${input.repo.name}`;
  try {
    const repo = await gh.get<{ permissions?: { push?: boolean }; has_issues?: boolean }>(
      repoPath(input.repo),
    );
    const canPush = input.app
      ? input.app.permissions?.contents === "write"
      : repo.permissions?.push === true;
    const who = input.app ? "the App" : "the token";
    add(
      canPush
        ? { status: "ok", what: `${name}: ${who} can push` }
        : {
            status: "fail",
            what: `${name}: ${who} can't push`,
            fix: input.app
              ? "give the App read and write access to Contents, and accept the new permissions on its installation"
              : "use a token with write access to the repository",
          },
    );
    if (repo.has_issues === false) {
      add({
        status: "fail",
        what: `${name}: issues are turned off`,
        fix: "turn on Issues in the repository's settings",
      });
    }
  } catch (err) {
    add({
      status: "fail",
      what: `${name}: can't read the repository: ${message(err)}`,
      fix: "check the name, and that the token can see it",
    });
    return;
  }
  const labels = new Set(
    (await gh.list<{ name: string }>(`${repoPath(input.repo)}/labels`)).map((l) => l.name),
  );
  const missing = LABEL_DEFINITIONS.map((l) => l.name).filter((l) => !labels.has(l));
  add(
    missing.length
      ? {
          status: "warn",
          what: `${name}: ${String(missing.length)} of Ash's labels are missing (${missing.join(", ")})`,
          fix: `run \`ash init --repo ${name}\`, or let the first run add them`,
        }
      : { status: "ok", what: `${name}: Ash's labels are there` },
  );
  // With tickets in Linear or Jira, that tracker's own line says how they are linked.
  if (!input.hosts) add({ status: "ok", what: `Links between tickets: ${LINKS_NOTE}` });
}

async function checkProject(
  dir: string,
  env: NodeJS.ProcessEnv,
  add: (f: Finding) => void,
): Promise<Config | undefined> {
  if (!(await isDir(join(dir, ".ash")))) {
    add({
      status: "fail",
      what: `${dir} has no .ash folder`,
      fix: "run `ash init` in the project's checkout",
    });
    return undefined;
  }
  let config: Config;
  try {
    config = await loadConfig(dir, { env });
    add({
      status: "ok",
      what: `.ash/config.yml is valid${config.extends ? `, and starts from ${config.extends}` : ""}`,
    });
  } catch (err) {
    if (err instanceof SharedFileError) {
      add({ status: "fail", what: message(err.what), fix: err.fix });
      return undefined;
    }
    add({
      status: "fail",
      what: `.ash/config.yml is invalid: ${message(err)}`,
      fix: "fix the file; `ash init` shows a commented example",
    });
    return undefined;
  }
  const shared = isShared(config.image);
  if (await isFile(shared ? locate(config.image, env) : join(dir, config.image)))
    add({ status: "ok", what: `${config.image} is there` });
  else
    add({
      status: "fail",
      what: `${config.image} is missing${shared ? " on this machine" : ""}`,
      fix: shared ? "put the file there, or change `image`" : "run `ash init`",
    });

  if (!(await isFile(join(dir, config.check)))) {
    add({ status: "fail", what: `${config.check} is missing`, fix: "run `ash init`" });
  } else if (!(await isExecutable(join(dir, config.check)))) {
    add({
      status: "fail",
      what: `${config.check} isn't executable`,
      fix: `run \`chmod +x ${config.check}\` and commit it`,
    });
  } else {
    add({ status: "ok", what: `${config.check} is there and executable` });
  }

  const { pulls } = config;
  const example = { ticket: "#12", key: "12", title: "Add search", labels: [] };
  add({
    status: "ok",
    what: `A ticket "Add search" gets a branch like ${branchFor(pulls, example)} and a pull request titled "${pullTitle(pulls, example)}"`,
  });
  if (pulls.template && !(await isFile(join(dir, pulls.template)))) {
    add({
      status: "fail",
      what: `The pull request template ${pulls.template} is missing`,
      fix: "add the file, or change pulls.template in .ash/config.yml",
    });
  }

  for (const [script, on] of [
    [config.mutation, "mutation testing is on"],
    [config.screenshots, "pull requests show screenshots"],
  ] as const) {
    if (!(await isFile(join(dir, script)))) continue;
    add(
      (await isExecutable(join(dir, script)))
        ? { status: "ok", what: `${script} is there: ${on}` }
        : {
            status: "fail",
            what: `${script} isn't executable`,
            fix: `run \`chmod +x ${script}\` and commit it`,
          },
    );
  }

  try {
    const services = await loadServices(dir, config.services);
    add({
      status: "ok",
      what: services.length ? `Services: ${services.map((s) => s.name).join(", ")}` : "No services",
    });
  } catch (err) {
    add({
      status: "fail",
      what: `${config.services} is invalid: ${message(err)}`,
      fix: "fix the file",
    });
  }
  return config;
}

/** The report as lines for a terminal. */
export function renderDoctor(report: DoctorReport): string {
  const mark = { ok: "✓", warn: "!", fail: "✗" } as const;
  const lines = report.findings.flatMap((f) => [
    `${mark[f.status]} ${f.what}`,
    ...(f.fix && f.status !== "ok" ? [`    fix: ${f.fix}`] : []),
  ]);
  if (report.config) {
    lines.push(
      "",
      "Settings in effect (defaults included):",
      "",
      ...stringify(report.config)
        .trimEnd()
        .split("\n")
        .map((l) => `  ${l}`),
    );
  }
  return lines.join("\n");
}

/** An error on one line, short enough to read. */
const message = (err: unknown): string => {
  const text = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").trim();
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
};

async function isDir(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
