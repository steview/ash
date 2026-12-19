import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { agentFor } from "../agents/index.js";
import { EXTRA_CA_FILE, hash, workerContainerfile } from "../docker/images.js";
import { Docker, type ContainerSpec, type Mount } from "../docker/docker.js";
import { repoPath, type GitHub } from "../github/client.js";
import { getIssue } from "../github/issues.js";
import { branchName, names, runId, type TicketRef } from "../naming.js";
import { loadConfig, type Config } from "../project/config.js";
import { loadServices, workerEnvFromServices, type Service } from "../project/services.js";
import { run, type Exec } from "../util/exec.js";

export interface RunOptions {
  /** Where Ash keeps mirrors and run folders. Default `~/.ash`. */
  home?: string;
  /** Push the branch and open a pull request. Off for a local try. */
  publish: boolean;
  /** Work from this branch instead of the project's base branch. */
  base?: string;
  /** Override the project's agent, for example to use the script agent. */
  agentOverride?: Partial<Config["agent"]>;
  log?: (line: string) => void;
  /** Echo agent and check output as it happens. */
  echo?: boolean;
  env?: NodeJS.ProcessEnv;
}

export type Outcome = "pr-opened" | "draft-pr-opened" | "no-changes" | "tried" | "failed";

export interface RunRecord {
  ticket: string;
  branch: string;
  base: string;
  agent: string;
  model: string | null;
  startedAt: string;
  endedAt: string;
  agentExit: number | null;
  checkPassed: boolean | null;
  commits: number;
  outcome: Outcome;
  pullRequest: string | null;
  error: string | null;
  folder: string;
}

interface PullRequest {
  html_url: string;
  number: number;
}

/**
 * Runs one ticket by hand: clone, branch, start the services and a worker with
 * the coding agent, run the check, then push and open a pull request.
 */
export async function runTicket(
  gh: GitHub,
  execFn: Exec,
  ticket: TicketRef,
  opts: RunOptions,
): Promise<RunRecord> {
  const log = opts.log ?? (() => undefined);
  const env = opts.env ?? process.env;
  const docker = new Docker(execFn);
  const id = runId(ticket);
  const ashHome = opts.home ?? join(homedir(), ".ash");
  const folder = join(ashHome, "runs", id);
  const dirs = {
    workspace: join(folder, "workspace"),
    home: join(folder, "home"),
    input: join(folder, "in"),
    output: join(folder, "out"),
    logs: join(folder, "logs"),
  };
  const repoRef = { owner: ticket.owner, name: ticket.repo };
  const startedAt = new Date().toISOString();

  const issue = await getIssue(gh, repoRef, ticket.number);
  if (issue.pull_request) throw new Error(`#${String(ticket.number)} is a pull request`);
  if (issue.state !== "open") throw new Error(`#${String(ticket.number)} is closed`);
  const branch = branchName(ticket, issue.title);

  const record: RunRecord = {
    ticket: `${ticket.owner}/${ticket.repo}#${String(ticket.number)}`,
    branch,
    base: "",
    agent: "",
    model: null,
    startedAt,
    endedAt: "",
    agentExit: null,
    checkPassed: null,
    commits: 0,
    outcome: "failed",
    pullRequest: null,
    error: null,
    folder,
  };

  const network = names.network(ticket);
  const started: string[] = [];
  try {
    // Fresh folders for this attempt. `home` is kept so an agent session can resume later.
    for (const d of [dirs.workspace, dirs.input, dirs.output, dirs.logs]) {
      await rm(d, { recursive: true, force: true });
    }
    for (const d of Object.values(dirs)) await mkdir(d, { recursive: true });

    log(`Ticket: ${record.ticket} "${issue.title}"`);
    const mirror = await updateMirror(execFn, ashHome, ticket);
    const configured = await configAt(execFn, mirror, dirs.workspace, opts.base ?? "HEAD");
    const config: Config = opts.base ? { ...configured, base: opts.base } : configured;
    const base = await run(execFn, "git", ["-C", mirror, "rev-parse", `refs/heads/${config.base}`]);
    record.base = base;
    await prepareWorkspace(execFn, mirror, dirs.workspace, ticket, branch, base);
    log(`Branch ${branch} from ${config.base} at ${base.slice(0, 7)}`);
    const user = workerUser();
    if (user.handOver) {
      for (const d of [dirs.workspace, dirs.home, dirs.output]) {
        await run(execFn, "chown", ["-R", `${user.uid}:${user.gid}`, d]);
      }
      await run(execFn, "git", ["config", "--global", "--add", "safe.directory", dirs.workspace]);
    }

    const agentConfig = { ...config.agent, ...opts.agentOverride };
    const effective: Config = { ...config, agent: agentConfig };
    const agent = agentFor(effective);
    record.agent = agent.name;
    record.model = agentConfig.model ?? null;
    const credentials = agent.credentials(env);
    const services = await loadServices(dirs.workspace, config.services);

    const extraCa = env.ASH_EXTRA_CA_CERT
      ? await readFile(env.ASH_EXTRA_CA_CERT, "utf8")
      : undefined;
    const workerImage = await buildImages(
      docker,
      ticket,
      dirs.workspace,
      effective,
      agent,
      log,
      dirs.logs,
      extraCa,
    );

    for (const path of config.caches) {
      await docker.prepareVolume(
        names.cacheVolume(ticket.repo, path),
        workerImage,
        `${user.uid}:${user.gid}`,
      );
    }
    await docker.removeNetwork(network);
    await docker.createNetwork(network);
    await startServices(docker, ticket, network, services, started, log);

    const promptTemplate = await readFile(
      new URL("../../prompts/work-ticket.md", import.meta.url),
      "utf8",
    );
    await writeFile(
      join(dirs.input, "prompt.md"),
      fill(promptTemplate, {
        branch,
        base: `${config.base} (${base.slice(0, 7)})`,
        check: config.check,
      }),
    );
    await writeFile(
      join(dirs.input, "ticket.md"),
      `# #${String(ticket.number)} ${issue.title}\n\n${issue.body ?? "(no description)"}\n`,
    );

    const worker: ContainerSpec = {
      name: names.worker(ticket),
      image: workerImage,
      network,
      env: { ...workerEnvFromServices(services), ...config.env, ASH_TICKET: record.ticket },
      secretEnv: Object.keys(credentials),
      mounts: workerMounts(dirs, ticket, config),
      workdir: "/workspace",
    };
    const dockerEnv = { ...env, ...credentials };

    log(`Running ${agent.name}${record.model ? ` (${record.model})` : ""}...`);
    await docker.remove(worker.name);
    const agentRun = await docker.run(
      {
        ...worker,
        command: agent.command({
          promptPath: "/ash/in/prompt.md",
          model: record.model ?? undefined,
        }),
      },
      {
        env: dockerEnv,
        logFile: join(dirs.logs, "agent.log"),
        echo: opts.echo ?? false,
        timeoutMs: config.timeouts.agent_minutes * 60_000,
      },
    );
    record.agentExit = agentRun.timedOut ? null : agentRun.code;
    log(agentRun.timedOut ? "Agent timed out" : `Agent finished (exit ${String(agentRun.code)})`);
    if (agentRun.timedOut) await docker.remove(worker.name);

    const leftovers = await run(execFn, "git", ["-C", dirs.workspace, "status", "--porcelain"]);
    if (leftovers) {
      await run(execFn, "git", ["-C", dirs.workspace, "add", "--all"]);
      await run(execFn, "git", [
        "-C",
        dirs.workspace,
        "commit",
        "--message",
        "Add changes the agent left uncommitted",
      ]);
      log("Committed changes the agent left uncommitted");
    }
    record.commits = Number(
      await run(execFn, "git", ["-C", dirs.workspace, "rev-list", "--count", `${base}..HEAD`]),
    );

    log(`Running the check: ${config.check}`);
    const check = await docker.run(
      {
        ...worker,
        name: `${worker.name}-check`,
        secretEnv: [],
        command: ["sh", "-c", config.check],
      },
      {
        logFile: join(dirs.logs, "check.log"),
        echo: opts.echo ?? false,
        timeoutMs: config.timeouts.check_minutes * 60_000,
      },
    );
    record.checkPassed = check.code === 0 && !check.timedOut;
    log(record.checkPassed ? "Check passed" : "Check failed");

    if (record.commits === 0) {
      record.outcome = "no-changes";
      log("The agent made no commits, so there is nothing to publish");
    } else if (!opts.publish) {
      record.outcome = "tried";
      log(`Left ${String(record.commits)} commits on ${branch} in ${dirs.workspace}`);
    } else {
      await run(execFn, "git", [
        "-C",
        dirs.workspace,
        "push",
        "origin",
        `HEAD:refs/heads/${branch}`,
      ]);
      const summary = (
        await readFile(join(dirs.output, "summary.md"), "utf8").catch(() => "")
      ).trim();
      const checkTail = tail(check.stdout + check.stderr, 30);
      const pr = await gh.request<PullRequest>("POST", `${repoPath(repoRef)}/pulls`, {
        title: `(#${String(ticket.number)}) ${issue.title}`,
        head: branch,
        base: config.base,
        draft: !record.checkPassed,
        body: prBody({ ticket, summary, record, checkTail, check: config.check }),
      });
      record.pullRequest = pr.html_url;
      record.outcome = record.checkPassed ? "pr-opened" : "draft-pr-opened";
      log(`${record.checkPassed ? "Opened" : "Opened draft"} ${pr.html_url}`);
    }
  } catch (err) {
    record.error = err instanceof Error ? err.message : String(err);
    record.outcome = "failed";
    throw err;
  } finally {
    for (const name of started) await docker.remove(name);
    await docker.removeNetwork(network);
    record.endedAt = new Date().toISOString();
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "run.json"), `${JSON.stringify(record, null, 2)}\n`);
  }
  return record;
}

/**
 * The user the worker runs as: the host user, so files in the bind-mounted
 * folders belong to them. Never root, because agents refuse to skip
 * permission prompts as root; a root host gets 1000 and the folders are handed over.
 */
function workerUser(): { uid: string; gid: string; handOver: boolean } {
  const uid = process.getuid?.() ?? 1000;
  const gid = process.getgid?.() ?? 1000;
  if (uid === 0) return { uid: "1000", gid: "1000", handOver: true };
  return { uid: String(uid), gid: String(gid), handOver: false };
}

/** Keeps a bare mirror of the repository on the host, fetched before each run. */
async function updateMirror(execFn: Exec, ashHome: string, t: TicketRef): Promise<string> {
  const mirror = join(ashHome, "mirrors", t.owner, `${t.repo}.git`);
  const url = `https://github.com/${t.owner}/${t.repo}.git`;
  const exists = (await execFn("git", ["-C", mirror, "rev-parse", "--git-dir"])).code === 0;
  if (exists) {
    await run(execFn, "git", ["-C", mirror, "fetch", "--prune", "origin"]);
  } else {
    await mkdir(join(ashHome, "mirrors", t.owner), { recursive: true });
    await run(execFn, "git", ["clone", "--mirror", url, mirror]);
  }
  return mirror;
}

/** Reads the project's config from the default branch, before the workspace exists. */
async function configAt(
  execFn: Exec,
  mirror: string,
  scratch: string,
  ref: string,
): Promise<Config> {
  const r = await execFn("git", ["-C", mirror, "show", `${ref}:.ash/config.yml`]);
  await mkdir(join(scratch, ".ash"), { recursive: true });
  await writeFile(join(scratch, ".ash", "config.yml"), r.code === 0 ? r.stdout : "");
  const config = await loadConfig(scratch);
  await rm(scratch, { recursive: true, force: true });
  return config;
}

async function prepareWorkspace(
  execFn: Exec,
  mirror: string,
  workspace: string,
  t: TicketRef,
  branch: string,
  base: string,
): Promise<void> {
  await run(execFn, "git", ["clone", "--quiet", mirror, workspace]);
  const git = (...args: string[]): Promise<string> =>
    run(execFn, "git", ["-C", workspace, ...args]);
  await git("remote", "set-url", "origin", `https://github.com/${t.owner}/${t.repo}.git`);
  await git("checkout", "--quiet", "-b", branch, base);
  const name = (await execFn("git", ["config", "--global", "user.name"])).stdout.trim() || "Ash";
  const email =
    (await execFn("git", ["config", "--global", "user.email"])).stdout.trim() || "ash@localhost";
  await git("config", "user.name", name);
  await git("config", "user.email", email);
}

async function buildImages(
  docker: Docker,
  t: TicketRef,
  workspace: string,
  config: Config,
  agent: ReturnType<typeof agentFor>,
  log: (line: string) => void,
  logs: string,
  extraCa: string | undefined,
): Promise<string> {
  const containerfile = join(workspace, config.image);
  const stackText = await readFile(containerfile, "utf8").catch(() => {
    throw new Error(
      `No stack image: ${config.image} is missing. Add one, or set "image" in .ash/config.yml.`,
    );
  });
  const stackTag = names.stackImage(t.repo, hash(stackText));
  if (!(await docker.imageExists(stackTag))) {
    log(`Building stack image ${stackTag}`);
    await docker.buildFile(stackTag, containerfile, join(workspace, ".ash"), {
      logFile: join(logs, "build.log"),
    });
  }
  const { uid, gid } = workerUser();
  const workerText = workerContainerfile(stackTag, agent, { extraCa: extraCa !== undefined });
  const workerTag = names.workerImage(t.repo, hash(workerText, uid, gid, extraCa ?? ""));
  if (!(await docker.imageExists(workerTag))) {
    log(`Building worker image ${workerTag}`);
    await docker.buildText(
      workerTag,
      workerText,
      { ASH_UID: uid, ASH_GID: gid },
      { logFile: join(logs, "build.log") },
      extraCa === undefined ? {} : { [EXTRA_CA_FILE]: extraCa },
    );
  }
  return workerTag;
}

async function startServices(
  docker: Docker,
  t: TicketRef,
  network: string,
  services: readonly Service[],
  started: string[],
  log: (line: string) => void,
): Promise<void> {
  for (const s of services) {
    const name = names.service(t, s.name);
    await docker.remove(name);
    await docker.start({ name, image: s.image, network, alias: s.name, env: s.env });
    started.push(name);
    if (s.ready) await docker.waitUntil(name, s.ready);
    log(`Started ${s.name}`);
  }
}

function workerMounts(
  dirs: { workspace: string; home: string; input: string; output: string },
  t: TicketRef,
  config: Config,
): Mount[] {
  return [
    { source: dirs.workspace, target: "/workspace" },
    { source: dirs.home, target: "/home/ash" },
    { source: dirs.input, target: "/ash/in", readOnly: true },
    { source: dirs.output, target: "/ash/out" },
    ...config.caches.map((path) => ({
      source: names.cacheVolume(t.repo, path),
      target: path,
      volume: true,
    })),
  ];
}

/** Replaces `{{name}}` placeholders. Unknown placeholders are an error. */
export function fill(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => {
    const v = values[key];
    if (v === undefined) throw new Error(`prompt placeholder {{${key}}} has no value`);
    return v;
  });
}

function tail(text: string, lines: number): string {
  return text.trimEnd().split("\n").slice(-lines).join("\n");
}

export function prBody(p: {
  ticket: TicketRef;
  summary: string;
  record: RunRecord;
  checkTail: string;
  check: string;
}): string {
  const status = p.record.checkPassed
    ? `\`${p.check}\` passed.`
    : `**\`${p.check}\` failed**, so this is a draft. The last lines of its output:\n\n\`\`\`\n${p.checkTail}\n\`\`\``;
  return [
    `Closes #${String(p.ticket.number)}`,
    "",
    p.summary || "_The agent did not write a summary._",
    "",
    "---",
    "",
    status,
    "",
    `Run by Ash with ${p.record.agent}${p.record.model ? ` (${p.record.model})` : ""} ` +
      `from \`${p.record.base.slice(0, 7)}\`, ${String(p.record.commits)} ${p.record.commits === 1 ? "commit" : "commits"}.`,
  ].join("\n");
}
