#!/usr/bin/env node
import { Command } from "commander";
import {
  appBotLogin,
  appCredentialsFromEnv,
  installationTokens,
  withGitToken,
  type AppCredentials,
} from "./github/app.js";
import { GitHub, parseIssueRef, parseRepo, resolveToken, type RepoRef } from "./github/client.js";
import { DeliveryFilter, startWebhooks } from "./daemon/webhooks.js";
import { ensureLabels, loadEpicTree, refreshEpicTree } from "./github/issues.js";
import { doctor, renderDoctor } from "./project/doctor.js";
import { initProject } from "./project/init.js";
import {
  assertSandbox,
  resetSandbox,
  resetTickets,
  verifySandbox,
  verifyTickets,
} from "./sandbox/reset.js";
import { loadScenario, scenarioTree } from "./sandbox/scenario.js";
import { runTicket } from "./run/run.js";
import type { Tree } from "./tree/graph.js";
import { exec, type Exec } from "./util/exec.js";
import { Daemon, parseTicketKey } from "./daemon/daemon.js";
import { names } from "./naming.js";
import { Store } from "./daemon/store.js";
import { renderLedger } from "./daemon/ledger.js";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { renderMermaid, renderText } from "./tree/render.js";

/**
 * How Ash signs in to GitHub: as a GitHub App when ASH_GITHUB_APP_ID and
 * ASH_GITHUB_APP_PRIVATE_KEY_FILE are set, otherwise with a personal token.
 * With an App, git gets the installation token too.
 */
async function githubAuth(
  repos: readonly RepoRef[],
  baseExec: Exec,
): Promise<{ gh: GitHub; exec: Exec; app?: AppCredentials }> {
  const app = await appCredentialsFromEnv(process.env, (p) => readFile(p, "utf8"));
  if (!app) return { gh: new GitHub(await resolveToken()), exec: baseExec };
  const owners = new Set(repos.map((r) => r.owner.toLowerCase()));
  const first = repos[0];
  if (!first || owners.size > 1) {
    throw new Error("With a GitHub App, every --repo must belong to the same owner.");
  }
  const token = installationTokens(app, first);
  return { gh: new GitHub(token), exec: withGitToken(baseExec, token), app };
}

const program = new Command()
  .name("ash")
  .description("A software factory that turns tickets into reviewed pull requests.");

program
  .command("tree")
  .description(
    "Show an epic's dependency tree: what blocks what, and how many agents can work at once",
  )
  .argument("<epic>", "an epic issue, as owner/name#number, or a scenario file with --file")
  .option("-f, --file", "read the tree from a scenario file instead of GitHub")
  .option("-m, --mermaid", "print Mermaid instead of text")
  .option("-u, --update", "also rewrite the tree in the epic's description")
  .action(async (epic: string, opts: { file?: boolean; mermaid?: boolean; update?: boolean }) => {
    let tree: Tree;
    if (opts.file) {
      tree = scenarioTree(await loadScenario(epic));
    } else {
      const { repo, number } = parseIssueRef(epic);
      const gh = new GitHub(await resolveToken());
      tree = opts.update
        ? await refreshEpicTree(gh, repo, number)
        : await loadEpicTree(gh, repo, number);
    }
    console.log(opts.mermaid ? renderMermaid(tree) : renderText(tree));
  });

program
  .command("run")
  .description(
    "Move one ticket on by hand: post a plan for review, or build, check and review it and open a pull request",
  )
  .argument("<ticket>", "the ticket, as owner/name#number")
  .option("--no-pr", "don't write to GitHub: print the plan, or leave the branch on this machine")
  .option("--no-plan", "build straight away, as if the ticket were labelled ash:no-plan")
  .option("--base <branch>", "work from this branch instead of the project's base branch")
  .option("--model <model>", "use this model for every role instead of the project's settings")
  .option(
    "--script <command>",
    "run this shell command instead of a coding agent (for testing Ash)",
  )
  .option("--quiet", "don't show the agent's output as it works")
  .option("--verbose", "show all of the check's output as it runs, not only the end when it fails")
  .action(
    async (
      ref: string,
      opts: {
        pr: boolean;
        plan: boolean;
        base?: string;
        model?: string;
        script?: string;
        quiet?: boolean;
        verbose?: boolean;
      },
    ) => {
      const { repo, number } = parseIssueRef(ref);
      const auth = await githubAuth([repo], exec);
      const gh = auth.gh;
      const agentOverride = {
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.script ? { provider: "script" as const, script: opts.script } : {}),
      };
      const record = await runTicket(
        gh,
        auth.exec,
        { owner: repo.owner, repo: repo.name, number },
        {
          publish: opts.pr,
          skipPlan: !opts.plan,
          ...(opts.base ? { base: opts.base } : {}),
          agentOverride,
          echo: !opts.quiet,
          verbose: opts.verbose === true,
          log: (line) => {
            console.log(`ash: ${line}`);
          },
        },
      );
      console.log(`ash: ${record.outcome}. Run folder: ${record.folder}`);
      if (["failed", "no-changes", "stopped", "draft-pr-opened"].includes(record.outcome)) {
        process.exitCode = 1;
      }
    },
  );

/**
 * Removes the containers and network an abandoned run left behind, in
 * whichever runtimes are installed.
 */
async function removeRunContainers(execFn: Exec, key: string): Promise<void> {
  const prefix = names.network(parseTicketKey(key));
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

const storePath = (): string => join(process.env.ASH_HOME ?? join(homedir(), ".ash"), "ash.db");

program
  .command("serve")
  .description(
    "Run the control plane: poll GitHub, start tickets labelled ash:go up to the cap, and keep labels tidy",
  )
  .requiredOption("--repo <owner/name...>", "repositories to watch (repeat or list several)")
  .option("--max-runs <n>", "most runs at once, across all repositories", "2")
  .option(
    "--interval <seconds>",
    "how often to poll GitHub (default 30, or 300 with --webhook-port)",
  )
  .option(
    "--webhook-port <port>",
    "also listen for GitHub webhooks on this port, signed with ASH_WEBHOOK_SECRET; each one triggers a poll",
  )
  .option("--model <model>", "use this model for every role instead of the project's settings")
  .option(
    "--script <command>",
    "run this shell command instead of a coding agent (for testing Ash)",
  )
  .action(
    async (opts: {
      repo: string[];
      maxRuns: string;
      interval?: string;
      webhookPort?: string;
      model?: string;
      script?: string;
    }) => {
      const repos = opts.repo.map(parseRepo);
      const maxRuns = Number(opts.maxRuns);
      const interval = opts.interval ?? (opts.webhookPort ? "300" : "30");
      const intervalMs = Number(interval) * 1000;
      if (!Number.isInteger(maxRuns) || maxRuns < 1)
        throw new Error("--max-runs must be 1 or more");
      if (!(intervalMs >= 5000)) throw new Error("--interval must be at least 5 seconds");
      const auth = await githubAuth(repos, exec);
      const gh = auth.gh;
      const store = new Store(storePath());
      const stamp = (): string => new Date().toTimeString().slice(0, 8);
      const log = (line: string): void => {
        console.log(`${stamp()} ${line}`);
      };
      // Runs get their own process group, so Ctrl-C stops Ash's polling without killing them.
      const detachedExec: Exec = (cmd, args, o) => auth.exec(cmd, args, { ...o, detached: true });
      const agentOverride = {
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.script ? { provider: "script" as const, script: opts.script } : {}),
      };
      const daemon = new Daemon({
        gh,
        store,
        repos,
        maxRuns,
        log,
        runTicket: (ticket) =>
          runTicket(gh, detachedExec, ticket, {
            publish: true,
            agentOverride,
            echo: false,
            log: (line) => {
              log(`${ticket.owner}/${ticket.repo}#${String(ticket.number)}: ${line}`);
            },
          }),
      });
      for (const ticket of daemon.recover()) {
        await removeRunContainers(exec, ticket);
      }
      const state = { stopping: false, wake: false };
      if (opts.webhookPort) {
        const secret = process.env.ASH_WEBHOOK_SECRET;
        if (!secret)
          throw new Error("--webhook-port needs ASH_WEBHOOK_SECRET, the secret set on the webhook");
        const self = auth.app ? await appBotLogin(auth.app) : undefined;
        startWebhooks({
          port: Number(opts.webhookPort),
          secret,
          filter: new DeliveryFilter(
            new Set(repos.map((r) => `${r.owner}/${r.name}`.toLowerCase())),
            self,
          ),
          wake: (d) => {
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
        `Watching ${repos.map((r) => `${r.owner}/${r.name}`).join(", ")}${auth.app ? " as a GitHub App" : ""}: up to ${String(maxRuns)} at once, polling every ${interval}s. Ctrl-C to stop.`,
      );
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
        firstStopAt = Date.now();
        daemon.drain();
        log(
          daemon.running
            ? `Stopping after ${String(daemon.running)} run(s) in progress finish. Ctrl-C again to stop now.`
            : "Stopping.",
        );
      });
      const woken = (): boolean => state.wake;
      while (!stopped()) {
        state.wake = false;
        await daemon.poll();
        const until = Date.now() + intervalMs;
        while (!stopped() && !woken() && Date.now() < until) {
          await new Promise((r) => setTimeout(r, 250));
        }
      }
      await daemon.idle();
      store.close();
    },
  );

program
  .command("ledger")
  .description("Show the runs the control plane has recorded, oldest first")
  .option("--limit <n>", "how many of the latest runs to show", "30")
  .action((opts: { limit: string }) => {
    const store = new Store(storePath());
    console.log(renderLedger(store.ledger(Number(opts.limit)), new Date()));
    store.close();
  });

program
  .command("init")
  .description(
    "Add an .ash folder to a project: an image to work in, a check, and a config to edit",
  )
  .argument("[dir]", "the project's checkout", ".")
  .option("--repo <owner/name>", "also add Ash's labels to this GitHub repository")
  .action(async (dir: string, opts: { repo?: string }) => {
    const { readdir } = await import("node:fs/promises");
    const files = new Set(await readdir(dir));
    const result = await initProject(dir, files);
    console.log(
      result.stack === "unknown"
        ? "No stack recognised: .ash/check is a placeholder to edit."
        : `Looks like a ${result.stack} project.${result.others.length ? ` Also found ${result.others.join(", ")}: add what it needs to .ash/Containerfile and .ash/check.` : ""}`,
    );
    for (const f of result.written) console.log(`  wrote ${f}`);
    for (const f of result.kept) console.log(`  kept ${f}, which was already there`);
    if (opts.repo) {
      const repo = parseRepo(opts.repo);
      await ensureLabels(new GitHub(await resolveToken()), repo);
      console.log(`  added Ash's labels to ${opts.repo}`);
    }
    console.log(
      "\nNext: check .ash/check runs your tests as CI does, commit the .ash folder, then run `ash doctor`.",
    );
  });

program
  .command("doctor")
  .description(
    "Check that this machine, GitHub and the project are ready for Ash. Changes nothing.",
  )
  .option("--dir <dir>", "the project's checkout", ".")
  .option("--repo <owner/name>", "the GitHub repository Ash will work on")
  .action(async (opts: { dir: string; repo?: string }) => {
    const gh = await resolveToken().then(
      (t) => new GitHub(t),
      (err: unknown) => (err instanceof Error ? err : new Error(String(err))),
    );
    const report = await doctor({
      exec,
      env: process.env,
      nodeVersion: process.versions.node,
      dir: opts.dir,
      gh,
      ...(opts.repo ? { repo: parseRepo(opts.repo) } : {}),
    });
    console.log(renderDoctor(report));
    if (report.findings.some((f) => f.status === "fail")) process.exitCode = 1;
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
