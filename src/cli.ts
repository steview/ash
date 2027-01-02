#!/usr/bin/env node
import { Command } from "commander";
import { appBotLogin } from "./github/app.js";
import { GitHub, parseRepo, resolveToken } from "./github/client.js";
import { DeliveryFilter, startWebhooks } from "./daemon/webhooks.js";
import { ROUTINE_PROMPT } from "./cloud/cloud.js";
import { setupScriptFor } from "./cloud/setup-script.js";
import { connect, connectOne } from "./hosts/connect.js";
import type { Hosts } from "./hosts/types.js";
import { loadEpicTree, refreshEpicTree } from "./hosts/epic.js";
import {
  parseProject,
  parseTicket,
  parseTicketsIn,
  projectName,
  splitPath,
} from "./hosts/resolve.js";
import { parseConfig, resolveConfig, type BoardSettings, type Config } from "./project/config.js";
import { diagnose } from "./project/diagnose.js";
import { renderDoctor } from "./project/doctor.js";
import { applyPlan } from "./planning/apply.js";
import { changePlan, makePlan } from "./planning/plan.js";
import { makeSuite, type PlanningDeps } from "./planning/suite.js";
import { Cancelled, terminalPrompter } from "./project/prompter.js";
import { setUpCloud } from "./project/cloud-setup.js";
import { setUp } from "./project/setup.js";
import type { InitFlags } from "./project/wizard.js";
import {
  assertSandbox,
  resetSandbox,
  resetTickets,
  verifySandbox,
  verifyTickets,
} from "./sandbox/reset.js";
import { loadScenario, scenarioTree } from "./sandbox/scenario.js";
import { learnFromPull, runTicket } from "./run/run.js";
import type { Tree } from "./tree/graph.js";
import { exec, type Exec } from "./util/exec.js";
import { BoardSync } from "./board/sync.js";
import { Daemon, parseTicketKey, type DaemonStatus } from "./daemon/daemon.js";
import { names } from "./naming.js";
import { notifyRun } from "./notify/notify.js";
import { parseStatusPort, startStatusPage, type StatusPage } from "./daemon/status-page.js";
import { Store } from "./daemon/store.js";
import { renderLedger, renderLimits } from "./daemon/ledger.js";
import { parsePauseAt } from "./daemon/guard.js";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { renderMermaid, renderText } from "./tree/render.js";

const say = (line: string): void => {
  console.log(`ash: ${line}`);
};

/** Example commands for the end of a command's help, each with what it does. */
const examples = (...rows: readonly (readonly [command: string, does: string])[]): string =>
  ["\nExamples:", ...rows.map(([command, does]) => `  ${command}\n      ${does}`)].join("\n");

const program = new Command()
  .name("ash")
  .description("A software factory that turns tickets into reviewed pull requests.")
  .addHelpText(
    "after",
    `
Run \`ash help <command>\` for a command's options and examples.

New here? Run \`ash init\` in your project's checkout. It asks how Ash should work there and sets it up.
How it all works: https://github.com/steview/ash/blob/main/docs/README.md`,
  );

program
  .command("tree")
  .description(
    "Show an epic's dependency tree: what blocks what, and how many agents can work at once",
  )
  .argument(
    "<epic>",
    "an epic, as owner/name#number, gitlab:group/name#number, azure:organisation/project/name#number, linear:TEAM-number or jira:PROJECT-number with --repo, or a scenario file with --file",
  )
  .option(
    "--repo <project>",
    "for an epic in Linear or Jira: the project its code is in, such as owner/name",
  )
  .option("-f, --file", "read the tree from a scenario file instead of GitHub")
  .option("-m, --mermaid", "print Mermaid instead of text")
  .option("-u, --update", "also rewrite the tree in the epic's description")
  .addHelpText(
    "after",
    examples(
      ["ash tree owner/name#12", "Show an epic's tree"],
      ["ash tree owner/name#12 --update", "Also redraw it in the epic's description"],
      ["ash tree --file scenario.yml --mermaid", "Draw a scenario file's tree as Mermaid"],
    ),
  )
  .action(
    async (
      epic: string,
      opts: { file?: boolean; mermaid?: boolean; update?: boolean; repo?: string },
    ) => {
      let tree: Tree;
      if (opts.file) {
        tree = scenarioTree(await loadScenario(epic));
      } else {
        const { project, number } = parseTicket(epic, opts.repo);
        const { tracker, elsewhere } = (await connectOne(project, exec)).hosts;
        tree = opts.update
          ? await refreshEpicTree(tracker, number, elsewhere)
          : await loadEpicTree(tracker, number, elsewhere);
      }
      console.log(opts.mermaid ? renderMermaid(tree) : renderText(tree));
    },
  );

program
  .command("run")
  .description(
    "Move one ticket on by hand: post a plan for review, or build, check and review it and open a pull request",
  )
  .argument(
    "<ticket>",
    "the ticket, as owner/name#number, gitlab:group/name#number, azure:organisation/project/name#number, or with --repo as linear:TEAM-number, jira:PROJECT-number or the path of its Markdown file",
  )
  .option(
    "--repo <project>",
    "for a ticket in Linear, Jira or a Markdown file: the project its code is in, such as owner/name, gitlab:group/name, bitbucket:workspace/name or azure:organisation/project/name",
  )
  .option(
    "--no-pr",
    "don't write to the tracker or forge: print the plan, or leave the branch on this machine",
  )
  .option("--no-plan", "build straight away, as if the ticket were labelled ash:no-plan")
  .option("--base <branch>", "work from this branch instead of the project's base branch")
  .option("--model <model>", "use this model for every role instead of the project's settings")
  .option(
    "--script <command>",
    "run this shell command instead of a coding agent (for testing Ash)",
  )
  .option("--quiet", "don't show the agent's output as it works")
  .option("--verbose", "show all of the check's output as it runs, not only the end when it fails")
  .addHelpText(
    "after",
    examples(
      ["ash run owner/name#30", "Post a plan, or build the ticket and open a pull request"],
      ["ash run owner/name#30 --no-plan", "Build straight away, without a reviewed plan"],
      ["ash run owner/name#30 --no-pr", "Write nothing to GitHub: keep the result here"],
      [
        "ash run linear:ASH-12 --repo gitlab:group/name",
        "Work on a Linear ticket whose code is on GitLab",
      ],
      [
        'ash run "backlog/tasks/task-2 - Show stock.md" --repo owner/name',
        "Work on a ticket in a Markdown file",
      ],
    ),
  )
  .action(
    async (
      ref: string,
      opts: {
        repo?: string;
        pr: boolean;
        plan: boolean;
        base?: string;
        model?: string;
        script?: string;
        quiet?: boolean;
        verbose?: boolean;
      },
    ) => {
      const { project, number } = parseTicket(ref, opts.repo);
      const auth = await connectOne(project, exec, process.env, say);
      const hosts = auth.hosts;
      const agentOverride = {
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.script ? { provider: "script" as const, script: opts.script } : {}),
      };
      const record = await runTicket(
        hosts,
        auth.exec,
        { ...splitPath(project.path), number },
        {
          publish: opts.pr,
          byHand: true,
          skipPlan: !opts.plan,
          ...(opts.base ? { base: opts.base } : {}),
          agentOverride,
          echo: !opts.quiet,
          verbose: opts.verbose === true,
          log: say,
        },
      );
      console.log(`ash: ${record.outcome}. Run folder: ${record.folder}`);
      if (["failed", "no-changes", "stopped", "draft-pr-opened"].includes(record.outcome)) {
        process.exitCode = 1;
      }
    },
  );

program
  .command("learn")
  .description(
    "Learn from one of Ash's finished pull requests: propose rules for the project from what people corrected. `ash serve` does this by itself",
  )
  .argument(
    "<project>",
    "the project, such as owner/name, gitlab:group/name, bitbucket:workspace/name@jira:PROJECT, azure:organisation/project/name, owner/name@linear:TEAM, owner/name@jira:PROJECT, owner/name@azure:organisation/project or owner/name@files:folder",
  )
  .argument("<pull>", "the number of the merged or closed pull request")
  .option("--no-pr", "don't propose anything: leave the rules on this machine")
  .option("--model <model>", "use this model instead of the project's setting")
  .option(
    "--script <command>",
    "run this shell command instead of a coding agent (for testing Ash)",
  )
  .addHelpText(
    "after",
    examples(
      ["ash learn owner/name 71", "Propose rules from pull request 71"],
      ["ash learn owner/name 71 --no-pr", "Show them without proposing anything"],
    ),
  )
  .action(
    async (name: string, pull: string, opts: { pr: boolean; model?: string; script?: string }) => {
      if (!/^\d+$/.test(pull)) throw new Error(`expected a pull request's number, got "${pull}"`);
      const project = parseProject(name);
      const auth = await connectOne(project, exec, process.env, say);
      const record = await learnFromPull(
        auth.hosts,
        auth.exec,
        splitPath(project.path),
        Number(pull),
        {
          publish: opts.pr,
          agentOverride: {
            ...(opts.model ? { model: opts.model } : {}),
            ...(opts.script ? { provider: "script" as const, script: opts.script } : {}),
          },
          echo: true,
          log: say,
        },
      );
      const ran = record.agents.length ? ` Run folder: ${record.folder}` : "";
      console.log(`ash: ${record.outcome}.${ran}`);
    },
  );

/**
 * Removes the containers and network an abandoned run left behind, in
 * whichever runtimes are installed.
 */
async function removeRunContainers(
  execFn: Exec,
  key: string,
  projects: readonly Hosts[],
): Promise<void> {
  const ticket = parseTicketKey(key);
  const hosts = projects.find((p) => p.forge.path === `${ticket.owner}/${ticket.repo}`);
  const prefix = names.network({
    ...ticket,
    ...(hosts && !ticket.key ? { key: hosts.tracker.branchKey(ticket.number) } : {}),
  });
  for (const bin of ["docker", "podman"]) {
    const listed = await execFn(bin, [
      "ps",
      "--all",
      "--quiet",
      "--filter",
      "label=ash=run",
      "--filter",
      `name=^${prefix}-`,
    ]).catch(() => undefined);
    if (!listed || listed.code !== 0) continue;
    const ids = listed.stdout.split("\n").filter(Boolean);
    if (ids.length) await execFn(bin, ["rm", "--force", "--volumes", ...ids]);
    await execFn(bin, ["network", "rm", prefix]);
    if (ids.length) console.log(`Removed ${String(ids.length)} container(s) left by ${key}`);
  }
}

/** A project's config, from its default branch. */
async function remoteConfig(project: Hosts): Promise<Config | undefined> {
  const text = await project.forge.readFile(".ash/config.yml");
  return text === undefined ? undefined : (await resolveConfig(text)).config;
}

async function boardSettings(project: Hosts): Promise<BoardSettings | undefined> {
  return (await remoteConfig(project))?.board;
}

program
  .command("board")
  .description(
    "Bring project boards up to date with their tickets, once. `ash serve` does this by itself, for projects whose config names a board",
  )
  .argument("<project...>", "the projects, such as owner/name")
  .option("--check", "show what would change, and change nothing")
  .option(
    "--config <path>",
    "read the settings from this file instead of the projects' own, such as to try them before you commit them",
  )
  .addHelpText(
    "after",
    examples(
      ["ash board owner/name --check", "Show what Ash would change on the project's board"],
      [
        "ash board owner/name --check --config .ash/config.yml",
        "Try settings you haven't committed yet",
      ],
      ["ash board acme/shop-api acme/shop-web", "Update the boards of two projects"],
    ),
  )
  .action(async (projects: string[], opts: { check?: boolean; config?: string }) => {
    const auth = await connect(projects.map(parseProject), exec, process.env, say);
    const { config } = opts;
    const own = config
      ? (await resolveConfig(await readFile(config, "utf8"))).config.board
      : undefined;
    const named = new Set<Hosts>();
    const sync = new BoardSync({
      projects: auth.projects,
      settings: async (project) => {
        const settings = config ? own : await boardSettings(project);
        if (settings) named.add(project);
        return settings;
      },
      open: auth.board,
      check: opts.check ?? false,
      log: say,
    });
    await sync.sync();
    const problems = sync.problems();
    for (const project of auth.projects) {
      if (named.has(project) || problems.some((p) => p.startsWith(`${project.forge.path}: `)))
        continue;
      say(
        `${project.forge.path}: no board. Set board.url in ${config ?? ".ash/config.yml on its default branch"}`,
      );
      process.exitCode = 1;
    }
    if (problems.length) process.exitCode = 1;
    else if (named.size && !sync.changed) say("Up to date: nothing to change.");
    else if (sync.changed && opts.check)
      say(`${String(sync.changed)} to change. Run it again without --check to do it.`);
  });

const storePath = (): string => join(process.env.ASH_HOME ?? join(homedir(), ".ash"), "ash.db");

/** How often `ash serve` looks for tickets to update on project boards. */
const BOARD_INTERVAL_MS = 30_000;

const withProblems = (status: DaemonStatus, more: readonly string[]): DaemonStatus => ({
  ...status,
  problems: [...status.problems, ...more],
});

program
  .command("serve")
  .description(
    "Run the control plane: poll the trackers, start tickets labelled ash:go up to the cap, and keep labels and project boards up to date",
  )
  .requiredOption(
    "--repo <project...>",
    "projects to watch, such as owner/name, gitlab:group/name, bitbucket:workspace/name@jira:PROJECT, azure:organisation/project/name, owner/name@linear:TEAM, owner/name@jira:PROJECT, owner/name@azure:organisation/project or owner/name@files:folder (repeat or list several)",
  )
  .option("--max-runs <n>", "most runs at once, across all repositories", "2")
  .option(
    "--pause-at <percent>",
    "hold new tickets once this much of the subscription's weekly usage limit is spent, until it resets; or off",
    "90",
  )
  .option("--interval <seconds>", "how often to poll (default 30, or 300 with --webhook-port)")
  .option(
    "--webhook-port <port>",
    "also listen for GitHub webhooks on this port, signed with ASH_WEBHOOK_SECRET; each one triggers a poll",
  )
  .option(
    "--status-port <port>",
    "show a status page on this port, to this machine only; or off",
    "4274",
  )
  .option("--model <model>", "use this model for every role instead of the project's settings")
  .option(
    "--script <command>",
    "run this shell command instead of a coding agent (for testing Ash)",
  )
  .addHelpText(
    "after",
    examples(
      ["ash serve --repo owner/name", "Watch one project"],
      [
        "ash serve --repo owner/name gitlab:group/name@linear:ASH --max-runs 4",
        "Watch two, one with its tickets in Linear, running up to four tickets at once",
      ],
      [
        "ash serve --repo owner/name@files:plans/online-orders",
        "Build a plan straight from its files, with no tracker",
      ],
    ),
  )
  .action(
    async (opts: {
      repo: string[];
      statusPort: string;
      maxRuns: string;
      pauseAt: string;
      interval?: string;
      webhookPort?: string;
      model?: string;
      script?: string;
    }) => {
      const specs = opts.repo.map(parseProject);
      const twice = specs.find((s, i) => specs.findIndex((o) => o.path === s.path) !== i);
      // Runs are kept by project and ticket number, which two trackers can share.
      if (twice) throw new Error(`--repo names ${twice.path} twice: Ash watches a project once`);
      const maxRuns = Number(opts.maxRuns);
      const pauseAt = parsePauseAt(opts.pauseAt);
      const statusPort = parseStatusPort(opts.statusPort);
      const interval = opts.interval ?? (opts.webhookPort ? "300" : "30");
      const intervalMs = Number(interval) * 1000;
      if (!Number.isInteger(maxRuns) || maxRuns < 1)
        throw new Error("--max-runs must be 1 or more");
      if (!(intervalMs >= 5000)) throw new Error("--interval must be at least 5 seconds");
      const stamp = (): string => new Date().toTimeString().slice(0, 8);
      const log = (line: string): void => {
        console.log(`${stamp()} ${line}`);
      };
      const auth = await connect(specs, exec, process.env, log);
      const store = new Store(storePath());
      // Runs get their own process group, so Ctrl-C stops Ash's polling without killing them.
      const detachedExec: Exec = (cmd, args, o) => auth.exec(cmd, args, { ...o, detached: true });
      const agentOverride = {
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.script ? { provider: "script" as const, script: opts.script } : {}),
      };
      /** The last thing each running ticket said, for the status page. */
      const activity = new Map<string, string>();
      const tell = (key: string, line: string): void => {
        activity.set(key, line);
        log(`${key}: ${line}`);
      };
      const daemon = new Daemon({
        store,
        watchWaiting: statusPort !== undefined,
        projects: auth.projects,
        maxRuns,
        pauseAt,
        statuses: async (project) => (await remoteConfig(project))?.statuses,
        ci: async (project) => {
          const ci = (await remoteConfig(project))?.ci ?? parseConfig("").ci;
          return ci ? { maxAttempts: ci.max_attempts } : undefined;
        },
        notify: async (project, what) => {
          const config = await remoteConfig(project);
          if (!config) return;
          for (const line of await notifyRun(config, what, process.env)) log(line);
        },
        log,
        runTicket: (ticket, hosts, onUsage, attempt) =>
          runTicket(hosts, detachedExec, ticket, {
            ...attempt,
            publish: true,
            agentOverride,
            echo: false,
            onUsage,
            log: (line) => {
              tell(`${ticket.owner}/${ticket.repo}#${String(ticket.number)}`, line);
            },
          }),
        learn: (pull, hosts, onUsage) =>
          learnFromPull(hosts, detachedExec, pull, pull.number, {
            publish: true,
            agentOverride,
            echo: false,
            onUsage,
            log: (line) => {
              tell(`${pull.owner}/${pull.repo}!${String(pull.number)}`, line);
            },
          }),
      });
      for (const ticket of daemon.recover()) {
        await removeRunContainers(exec, ticket, auth.projects);
      }
      const state = { stopping: false, wake: false };
      const boards = new BoardSync({
        projects: auth.projects,
        settings: boardSettings,
        open: auth.board,
        log,
      });
      if (opts.webhookPort) {
        const secret = process.env.ASH_WEBHOOK_SECRET;
        if (!secret)
          throw new Error("--webhook-port needs ASH_WEBHOOK_SECRET, the secret set on the webhook");
        const github = specs.filter((p) => p.forge === "github");
        if (!github.length)
          throw new Error("--webhook-port takes GitHub webhooks: watch a GitHub project");
        const self = auth.app ? await appBotLogin(auth.app) : undefined;
        startWebhooks({
          port: Number(opts.webhookPort),
          secret,
          filter: new DeliveryFilter(new Set(github.map((p) => p.path.toLowerCase())), self),
          wake: (d) => {
            if (d.event === "check_suite") daemon.ciChanged();
            log(`webhook: ${d.event} on ${d.repo ?? "?"} from ${d.sender ?? "?"}: polling now`);
            state.wake = true;
          },
          log,
        }).unref();
        log(
          `Listening for GitHub webhooks on port ${opts.webhookPort}${self ? ` (ignoring ${self}'s own)` : ""}`,
        );
      }
      log(
        `Watching ${specs.map(projectName).join(", ")}${auth.app ? " as a GitHub App" : ""}: up to ${String(maxRuns)} at once, polling every ${interval}s. Ctrl-C to stop.`,
      );
      let page: StatusPage | undefined;
      if (statusPort !== undefined) {
        page = await startStatusPage({
          port: statusPort,
          read: () => {
            const now = new Date();
            const active = store.active();
            for (const key of activity.keys()) {
              if (!active.some((r) => r.ticket === key)) activity.delete(key);
            }
            return {
              now,
              projects: specs.map(projectName),
              maxRuns,
              daemon: withProblems(daemon.status(), boards.problems()),
              active,
              finished: store.finished(20),
              limits: store.limits(now),
              activity,
            };
          },
          log,
        });
      }
      const stopped = (): boolean => state.stopping;
      // pnpm passes Ctrl-C on as well, so one press can arrive twice: ignore a repeat within a second.
      let firstStopAt = 0;
      process.on("SIGINT", () => {
        if (state.stopping && Date.now() - firstStopAt < 1000) return;
        if (state.stopping) {
          log("Stopping now. Runs still going are marked abandoned next time Ash starts.");
          process.exit(130);
        }
        state.stopping = true;
        boards.stop();
        firstStopAt = Date.now();
        daemon.drain();
        log(
          daemon.running
            ? `Stopping after ${String(daemon.running)} run(s) in progress finish. Ctrl-C again to stop now.`
            : "Stopping.",
        );
      });
      const woken = (): boolean => state.wake;
      // On its own, so that a board with a lot to change never holds up tickets.
      const keepingBoards = (async () => {
        while (!stopped()) {
          await boards.sync();
          const until = Date.now() + BOARD_INTERVAL_MS;
          while (!stopped() && Date.now() < until) await new Promise((r) => setTimeout(r, 250));
        }
      })();
      while (!stopped()) {
        state.wake = false;
        await daemon.poll();
        const until = Date.now() + intervalMs;
        while (!stopped() && !woken() && Date.now() < until) {
          await new Promise((r) => setTimeout(r, 250));
        }
      }
      await Promise.all([daemon.idle(), keepingBoards]);
      page?.close();
      store.close();
    },
  );

/** Options every planning command takes. */
interface PlanningFlags {
  agent?: string;
  model?: string;
  sandbox?: string;
  script?: string;
  quiet?: boolean;
  yes?: boolean;
  fresh?: boolean;
}

const planningOptions = (command: Command): Command =>
  command
    .option(
      "-y, --yes",
      "ask nothing: take the recommended answers (also what happens without a terminal)",
    )
    .option("--fresh", "start again instead of carrying on a conversation that didn't finish")
    .option(
      "--agent <agent>",
      "the coding agent: claude-code or opencode (default: the first repository's setting)",
    )
    .option("--model <model>", "the model, in the agent's own naming")
    .option("--sandbox <where>", "where the agent runs: docker or podman")
    .option(
      "--script <command>",
      "run this shell command instead of a coding agent (for testing Ash)",
    )
    .option("--quiet", "don't show the agent's output as it works");

function planningDeps(opts: PlanningFlags): PlanningDeps {
  const { agent, sandbox } = opts;
  if (agent !== undefined && agent !== "claude-code" && agent !== "opencode")
    throw new Error(`--agent takes claude-code or opencode, not ${agent}`);
  if (sandbox !== undefined && sandbox !== "docker" && sandbox !== "podman")
    throw new Error(`--sandbox takes docker or podman, not ${sandbox}`);
  const chosen = agent ? { ...parseConfig(`agent: { provider: ${agent} }`).agent } : {};
  const interactive = !opts.yes && process.stdin.isTTY && process.stdout.isTTY;
  return {
    exec,
    env: process.env,
    say,
    agentOverride: {
      ...chosen,
      ...(opts.model ? { model: opts.model } : {}),
      ...(opts.script ? { provider: "script", script: opts.script } : {}),
    },
    sandbox,
    echo: !opts.quiet,
    ...(interactive ? { ask: terminalPrompter } : {}),
  };
}

/** Runs a planning command. Ctrl-C at a question keeps the conversation for next time. */
async function planning(work: () => Promise<boolean>): Promise<void> {
  try {
    if (!(await work())) process.exitCode = 1;
  } catch (err) {
    if (!(err instanceof Cancelled)) throw err;
    say("Stopped. Run the same command to carry on from here.");
    process.exitCode = 1;
  }
}

planningOptions(
  program
    .command("suite")
    .description(
      "Work out which repositories a product needs, from an idea, a document or the repositories you have, and save the list",
    )
    .option(
      "--file <path>",
      "the list to write, and to start from if it's there",
      "catalog-info.yaml",
    )
    .option("--idea <text>", "what you want to build, or to change")
    .option("--from <document...>", "Markdown or plain text to work from")
    .option(
      "--repo <project...>",
      "repositories you have, such as owner/name, gitlab:group/name, bitbucket:workspace/name@jira:PROJECT, azure:organisation/project/name, owner/name@linear:TEAM, owner/name@jira:PROJECT, owner/name@azure:organisation/project or owner/name@files:folder",
    )
    .option(
      "--owner <account>",
      "where new repositories would go, such as acme, gitlab:acme/shop, bitbucket:acme or azure:acme/shop",
    )
    .option("--linear-team <key>", "the Linear team for repositories that don't name one")
    .option("--jira-project <key>", "the same, for a project in Jira"),
)
  .addHelpText(
    "after",
    `
The list is a Backstage catalog file, which you can edit. Ash never creates a repository without asking.
${examples(
  ["ash suite", "Say what you want to build, and answer Ash's questions"],
  ["ash suite --from vision.md", "Work from a document"],
  ["ash suite --repo acme/shop-api acme/shop-web", "Read the code you have, and describe it"],
  ['ash suite --idea "Add a mobile app"', "Change the list that's here already"],
)}`,
  )
  .action(
    async (
      opts: PlanningFlags & {
        file: string;
        idea?: string;
        from?: string[];
        repo?: string[];
        owner?: string;
        linearTeam?: string;
        jiraProject?: string;
      },
    ) => {
      const asked = opts.linearTeam
        ? `linear:${opts.linearTeam}`
        : opts.jiraProject && `jira:${opts.jiraProject}`;
      const tickets = asked ? parseTicketsIn(asked) : undefined;
      await planning(() => {
        if (opts.linearTeam && opts.jiraProject)
          throw new Error("use --linear-team or --jira-project, not both");
        if (asked && !tickets) throw new Error(`${asked} isn't a team or project's key`);
        return makeSuite(
          {
            file: opts.file,
            from: opts.from ?? [],
            repos: opts.repo ?? [],
            fresh: opts.fresh ?? false,
            ...(opts.idea ? { idea: opts.idea } : {}),
            ...(opts.owner ? { owner: opts.owner } : {}),
            ...(tickets ? { tickets } : {}),
          },
          planningDeps(opts),
        );
      });
    },
  );

const plan = planningOptions(
  program
    .command("plan")
    // So that "ash plan change <folder> --yes" is about the change.
    .enablePositionalOptions()
    .description(
      "Split a brief into small tickets across repositories, as files to read, edit and share. Creates nothing in a tracker until you apply it",
    )
    .argument("<brief...>", "Markdown or text files that say what you want")
    .option(
      "--suite <file>",
      "the list of repositories, which `ash suite` makes (default: catalog-info.yaml here)",
    )
    .option("--repo <project>", "one repository instead of a list, such as owner/name")
    .option(
      "--at <repo=commit>",
      "plan from an earlier commit, branch or tag of a repository, without what came later (repeat for several)",
      (value: string, before: string[]) => [...before, value],
      [],
    )
    .option("--out <folder>", "where to write the plan (default: plans/<its name>)"),
)
  .addHelpText(
    "after",
    examples(
      ["ash plan --repo acme/shop-web brief.md", "Plan work in one repository"],
      ["ash plan --suite catalog-info.yaml brief.md", "Plan work across the repositories listed"],
      [
        "ash plan --repo acme/shop-web --at v1.2.0 brief.md",
        "Plan as if nothing after v1.2.0 had happened",
      ],
      ["ash plan change plans/online-orders", "Say what to change in a plan"],
      ["ash plan apply plans/online-orders", "Create its epic and tickets"],
    ),
  )
  .action(
    async (
      briefs: string[],
      opts: PlanningFlags & { suite?: string; repo?: string; at: string[]; out?: string },
    ) => {
      await planning(() =>
        makePlan(
          {
            briefs,
            at: opts.at,
            fresh: opts.fresh ?? false,
            ...(opts.suite ? { suite: opts.suite } : {}),
            ...(opts.repo ? { repo: opts.repo } : {}),
            ...(opts.out ? { out: opts.out } : {}),
          },
          planningDeps(opts),
        ),
      );
    },
  );

planningOptions(
  plan
    .command("change")
    .description("Have the planner change a plan, taking in any edits people made to its files")
    .argument("<folder>", "the plan's folder")
    .argument("[what...]", "what should change; without it, Ash asks"),
)
  .addHelpText(
    "after",
    examples([
      'ash plan change plans/online-orders "Leave out gift cards"',
      "Change the plan without being asked",
    ]),
  )
  .action(async (dir: string, what: string[], opts: PlanningFlags) => {
    await planning(() =>
      changePlan(
        { dir, fresh: opts.fresh ?? false, ...(what.length ? { what: what.join(" ") } : {}) },
        planningDeps(opts),
      ),
    );
  });

plan
  .command("apply")
  .description(
    "Create a plan's epic and tickets in your trackers, with their links. Run it again to carry on after a problem",
  )
  .argument("<folder>", "the plan's folder, whoever wrote or edited it")
  .option("--epics <project>", "where the epic goes, instead of where the plan's list says")
  .option("--yes", "don't ask: create everything, but never a repository")
  .addHelpText(
    "after",
    `
Nothing starts on the tickets until you label them ash:go.
${examples(
  ["ash plan apply plans/online-orders", "See what will be created, then create it"],
  ["ash plan apply plans/online-orders --epics acme/shop-web", "Choose where the epic goes"],
)}`,
  )
  .action(async (dir: string, opts: { epics?: string; yes?: boolean }) => {
    await planning(() =>
      applyPlan({ dir, ...(opts.epics ? { epics: opts.epics } : {}) }, planningDeps(opts)),
    );
  });

program
  .command("ledger")
  .description(
    "Show the runs the control plane has recorded, oldest first, and how much of the usage limits is spent",
  )
  .option("--limit <n>", "how many of the latest runs to show", "30")
  .action((opts: { limit: string }) => {
    const store = new Store(storePath());
    const now = new Date();
    console.log(renderLedger(store.ledger(Number(opts.limit)), now));
    const limits = renderLimits(store.limits(now));
    if (limits) console.log(`\n${limits}`);
    store.close();
  });

program
  .command("init")
  .description(
    "Set Ash up in a project: ask how it should work, write the .ash folder, and check what's left to do. Every question has an option that answers it",
  )
  .argument("[dir]", "the project's checkout", ".")
  .option(
    "-y, --yes",
    "ask nothing: use the options given, and the defaults for the rest (also what happens without a terminal)",
  )
  .option(
    "--repo <project>",
    "the project, such as owner/name, gitlab:group/name, bitbucket:workspace/name@jira:PROJECT, azure:organisation/project/name, owner/name@linear:TEAM, owner/name@jira:PROJECT, owner/name@azure:organisation/project or owner/name@files:folder (default: from the origin remote)",
  )
  .option(
    "--config <path>",
    "a config outside the project for several projects to share, made if it isn't there",
  )
  .option(
    "--containerfile <path>",
    "the Dockerfile for the containers agents work in, made if it isn't there. Outside the project, several projects can share it",
  )
  .option("--base <branch>", "the branch Ash works from (default: the remote's default branch)")
  .option("--check <command>", "the command that says whether the project is healthy")
  .option("--base-image <image>", "the container image a new Containerfile starts from")
  .option("--sandbox <where>", "where agents run: docker, podman, daytona or claude-cloud")
  .option("--routine <id>", "for claude-cloud: the routine's API trigger id")
  .option(
    "--routine-token-env <name>",
    "for claude-cloud: the environment variable that holds the routine's token, not the token itself",
  )
  .option("--agent <agent>", "the coding agent: claude-code or opencode")
  .option("--model <model>", "the model, in the agent's own naming")
  .option("--endpoint <url>", "for opencode: your own model server's address")
  .option("--context <tokens>", "for --endpoint: the context window the server gives the model")
  .option("--plan-review", "post a plan and wait for a person before building")
  .option("--no-plan-review", "build without waiting for a plan to be approved")
  .option("--commit-name <name>", "the name on Ash's commits")
  .option("--commit-email <email>", "the email on Ash's commits")
  .option("--credit-agent", "keep the agent's credit to itself in commit messages")
  .option("--no-credit-agent", "leave the agent's credit out of commit messages")
  .option("--branch-name <template>", "how to name branches, such as feature/{ticket}-{slug}")
  .option(
    "--pull-title <template>",
    'how to title pull requests, such as "{type}: {title} ({ticket})"',
  )
  .option("--labels", "add Ash's labels to the project (with --yes, --repo does this too)")
  .option("--no-labels", "don't add Ash's labels")
  .addHelpText(
    "after",
    "\nNo option takes a secret, because it would stay in your shell's history. Ash reads secrets from its environment, and says at the end which ones are missing.",
  )
  .action(async (dir: string, opts: InitFlags & { yes?: boolean }) => {
    const { yes, ...flags } = opts;
    const interactive = !yes && process.stdin.isTTY && process.stdout.isTTY;
    const ready = await setUp(dir, flags, {
      exec,
      env: process.env,
      say: (line) => {
        console.log(line);
      },
      ...(interactive ? { ask: terminalPrompter } : {}),
    });
    if (!ready) process.exitCode = 1;
  });

program
  .command("doctor")
  .description(
    "Check that this machine, the project's hosts and the project are ready for Ash. Changes nothing.",
  )
  .option("--dir <dir>", "the project's checkout", ".")
  .option(
    "--repo <project>",
    "the project Ash will work on, such as owner/name, gitlab:group/name, bitbucket:workspace/name@jira:PROJECT, azure:organisation/project/name, owner/name@linear:TEAM, owner/name@jira:PROJECT, owner/name@azure:organisation/project or owner/name@files:folder",
  )
  .action(async (opts: { dir: string; repo?: string }) => {
    const project = opts.repo ? parseProject(opts.repo) : undefined;
    const report = await diagnose(exec, process.env, opts.dir, project);
    console.log(renderDoctor(report));
    if (report.findings.some((f) => f.status === "fail")) process.exitCode = 1;
  });

program
  .command("cloud-setup")
  .description(
    "Connect projects to Claude's cloud sessions: walks you through making each one's routine, saves its token and id, and tests it",
  )
  .argument("[dirs...]", "the projects' checkouts (default: this folder)")
  .action(async (dirs: string[]) => {
    if (!process.stdin.isTTY || !process.stdout.isTTY)
      throw new Error("ash cloud-setup asks questions, so it needs a terminal");
    const ok = await setUpCloud(dirs.length ? dirs : ["."], {
      exec,
      env: process.env,
      say: (line) => {
        console.log(line);
      },
      ask: terminalPrompter,
    });
    if (!ok) process.exitCode = 1;
  });

program
  .command("cloud-prompt")
  .description(
    "Print the fixed prompt to save on the routine that runs Ash's cloud sessions (sandbox: claude-cloud)",
  )
  .action(() => {
    console.log(ROUTINE_PROMPT);
  });

program
  .command("cloud-setup-script")
  .description(
    "Print a setup script for the cloud environment that builds the project's image ahead of time (cloud.container: true)",
  )
  .option("--dir <path>", "the project's checkout", ".")
  .action(async (opts: { dir: string }) => {
    console.log(await setupScriptFor(opts.dir));
  });

const sandbox = program.command("sandbox").description("Work with a rehearsal sandbox");

sandbox
  .command("reset")
  .description(
    "Close the sandbox's pull requests and issues, delete its branches, reset main to the baseline tag, and recreate the scenario's tickets",
  )
  .argument("<scenario>", "scenario file, such as sandbox/pantry/scenario.yml")
  .option("--yes", "confirm: this force-resets main and closes everything open")
  .option(
    "--tickets-only",
    "only recreate the issues; leave branches, pull requests and main alone",
  )
  .action(async (file: string, opts: { yes?: boolean; ticketsOnly?: boolean }) => {
    const scenario = await loadScenario(file);
    if (!opts.yes) {
      console.error(`This resets ${scenario.repo} completely. Run again with --yes to go ahead.`);
      process.exitCode = 1;
      return;
    }
    const gh = new GitHub(await resolveToken());
    const repo = parseRepo(scenario.repo);
    const log = (line: string): void => {
      console.log(line);
    };
    let result;
    let problems;
    if (opts.ticketsOnly) {
      await assertSandbox(gh, repo);
      result = await resetTickets(gh, repo, scenario, log);
      problems = await verifyTickets(gh, repo, scenario, result.epicNumber);
    } else {
      result = await resetSandbox(gh, repo, scenario, log);
      problems = await verifySandbox(gh, repo, scenario, result.epicNumber);
    }
    console.log("");
    console.log(renderText(result.tree));
    console.log("");
    if (problems.length) {
      for (const p of problems) console.error(`Problem: ${p.what}`);
      process.exitCode = 1;
    } else {
      console.log(`Verified: ${scenario.repo} is at its starting point.`);
    }
  });

program.parseAsync().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
