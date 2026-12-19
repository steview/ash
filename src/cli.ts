#!/usr/bin/env node
import { Command } from "commander";
import { GitHub, parseIssueRef, parseRepo, resolveToken } from "./github/client.js";
import { loadEpicTree, refreshEpicTree } from "./github/issues.js";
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
import { exec } from "./util/exec.js";
import { renderMermaid, renderText } from "./tree/render.js";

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
      },
    ) => {
      const { repo, number } = parseIssueRef(ref);
      const gh = new GitHub(await resolveToken());
      const agentOverride = {
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.script ? { provider: "script" as const, script: opts.script } : {}),
      };
      const record = await runTicket(
        gh,
        exec,
        { owner: repo.owner, repo: repo.name, number },
        {
          publish: opts.pr,
          skipPlan: !opts.plan,
          ...(opts.base ? { base: opts.base } : {}),
          agentOverride,
          echo: !opts.quiet,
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
