import { access } from "node:fs/promises";
import { join } from "node:path";
import { ROUTINE_PROMPT, ROUTINE_TOKEN_ENV } from "../cloud/cloud.js";
import { tryRoutine, type Trial, type TrialOptions } from "../cloud/trial.js";
import { connectOne } from "../hosts/connect.js";
import { splitPath, type ProjectSpec } from "../hosts/resolve.js";
import { copy } from "../util/clipboard.js";
import type { Exec } from "../util/exec.js";
import { writeInside } from "../util/files.js";
import { agentSettings, resolveConfig, ROLES, type Config } from "./config.js";
import { Cancelled, type Prompter } from "./prompter.js";
import { looksSecret, savedNames, saveSecret, secretsFile } from "./secrets.js";
import { allowedFiles, ashHomeOf } from "./shared.js";
import { editConfig, readFacts, type Change } from "./wizard.js";

export const ROUTINES_PAGE = "https://claude.ai/code/routines";
const CONFIG = ".ash/config.yml";

export interface CloudSetupDeps {
  exec: Exec;
  env: NodeJS.ProcessEnv;
  say: (line: string) => void;
  ask: Prompter;
  copy?: (text: string) => Promise<boolean>;
  /** Tests a routine with a session. */
  test?: (project: ProjectSpec, opts: Omit<TrialOptions, "cloneUrl">) => Promise<Trial>;
}

/** One repository to set up. */
interface Repo {
  root: string;
  project: ProjectSpec;
  configText: string;
  config: Config;
}

/** The trigger id in what someone copied: the Fire URL, the routine's page or the id itself. */
export function triggerId(text: string): string | undefined {
  return /^(?:https:\/\/\S+\/)?(trig_[A-Za-z0-9]+)(?:\/fire)?\/?$/.exec(text.trim())?.[1];
}

/** A variable for a repository's token: ASH_ROUTINE_TOKEN_WEB for acme/web, or with the owner too. */
export function tokenName(path: string, withOwner = false): string {
  const { owner, repo } = splitPath(path);
  const words = (withOwner ? `${owner}_${repo}` : repo).toUpperCase().replace(/[^A-Z0-9]+/g, "_");
  return `${ROUTINE_TOKEN_ENV}_${words.replace(/^_+|_+$/g, "") || "REPO"}`;
}

/** A checkout that can use cloud sessions, or an error that says why it can't. */
async function readRepo(dir: string, exec: Exec, env: NodeJS.ProcessEnv): Promise<Repo> {
  const facts = await readFacts(dir, exec, env);
  const { root, project, configText } = facts;
  if (!facts.git) throw new Error(`${root} isn't a git checkout`);
  if (project?.forge !== "github")
    throw new Error(
      `${root}: Claude's cloud sessions need a repository on GitHub, and its origin remote isn't one`,
    );
  await access(join(root, CONFIG)).catch(() => {
    throw new Error(`${root} has no ${CONFIG} yet. Run \`ash init\` there first`);
  });
  const { config } = await resolveConfig(configText, {
    env,
    allow: [...(await allowedFiles(ashHomeOf(env)))],
  });
  if (ROLES.some((r) => agentSettings(config, r).provider !== "claude-code"))
    throw new Error(
      `${root}: Claude's cloud sessions run Claude Code only, and this project uses another agent`,
    );
  return { root, project, configText, config };
}

/**
 * `ash cloud-setup`: for each repository, helps a person make the routine and
 * token that only claude.ai can make, saves both, and tests them. What is
 * saved stays if they stop, so running it again carries on. False if it
 * stopped or a test failed.
 */
export async function setUpCloud(dirs: readonly string[], deps: CloudSetupDeps): Promise<boolean> {
  const { exec, env, say, ask } = deps;
  // All of them before the first question, so a problem with the last doesn't come late.
  const repos = new Map<string, Repo>();
  for (const dir of dirs) {
    const repo = await readRepo(dir, exec, env);
    repos.set(repo.root, repo);
  }

  const file = secretsFile(env);
  const saved = await savedNames(file);
  const used = new Set<string>();
  const ready: { repo: Repo; routine: { id: string; token: string } }[] = [];
  const changed: Repo[] = [];
  let toLoad = false;

  /** The variable for a repository's token, and whether the token in it is this repository's. */
  const chooseName = async ({ project, config }: Repo): Promise<{ name: string; has: boolean }> => {
    const has = (name: string): boolean => saved.has(name) || Boolean(env[name]);
    const own = config.cloud.token_env ?? (config.cloud.routine ? ROUTINE_TOKEN_ENV : undefined);
    if (own && !used.has(own)) return { name: own, has: has(own) };
    const short = tokenName(project.path);
    if (!used.has(short)) {
      if (!has(short)) return { name: short, has: false };
      if (await ask.confirm(`${short} already has a token. Is it for ${project.path}?`, false))
        return { name: short, has: true };
    }
    const long = tokenName(project.path, true);
    let name = long;
    for (let n = 2; used.has(name) || has(name); n += 1) name = `${long}_${String(n)}`;
    return { name, has: false };
  };

  try {
    let first = true;
    for (const repo of repos.values()) {
      const { project, config, root } = repo;
      const path = project.path;
      const { name, has } = await chooseName(repo);
      used.add(name);
      let id = config.cloud.routine;
      let token = env[name] || undefined;

      const keep =
        id !== undefined &&
        has &&
        (await ask.confirm(`${path} already has routine ${id} and a token. Keep them?`, true));
      if (!keep) {
        // With a token saved but no id, the routine is made already.
        if (!has || id !== undefined) {
          if (first)
            ask.note(
              [
                "Claude has no command for making a routine's API token, so you make each routine",
                "on its web page. Ash does the rest.",
                "",
                "Before the first one, you need:",
                "- GitHub connected to Claude, with the Claude GitHub App on each repository",
                "- a cloud environment with what the projects' checks need",
              ].join("\n"),
              "Before you start",
            );
          first = false;
          const copied = await (deps.copy ?? ((text: string) => copy(exec, text)))(ROUTINE_PROMPT);
          if (!copied) say(`\nThe routine's prompt:\n\n${ROUTINE_PROMPT}\n`);
          ask.note(
            [
              `Open ${ROUTINES_PAGE} and make a new cloud task:`,
              "",
              `  Name          Ash ${splitPath(path).repo}`,
              `  Prompt        ${copied ? "paste it: it's on your clipboard" : "the text above"}`,
              "  Trigger       API",
              `  Repository    ${path}, and no other`,
              "  Environment   the one you made for this project",
              "  Model         the one every agent should use",
              "  Connectors    remove them all, under Advanced settings",
              "",
              "Create it, and leave the token on screen: it is shown only once.",
              "If you have made this routine already, edit it, and generate a new token there.",
            ].join("\n"),
            path,
          );
          token = await ask.secret(`Paste the token for ${path}. It won't show`, (v) =>
            /^sk-ant-[\w-]+$/.test(v) ? undefined : "A routine's token starts with sk-ant-",
          );
          // Straight away, because claude.ai never shows it again.
          await saveSecret(file, name, token);
          saved.add(name);
          toLoad = true;
          say(`  saved ${name} in ${file}`);
        }
        say(
          "  Now the Fire URL. Close the token's dialog if it is open, edit the task, and copy it from the API trigger there.",
        );
        const answer = await ask.text(`Paste the Fire URL for ${path}, from its API trigger`, {
          placeholder: "https://api.anthropic.com/v1/claude_code/routines/trig_…/fire",
          ...(id ? { initial: id } : {}),
          validate: (v) =>
            looksSecret(v)
              ? "That is a token, and it shows here. Generate a new one, and paste the Fire URL"
              : triggerId(v)
                ? undefined
                : "It has the id that starts with trig_ in it",
        });
        id = triggerId(answer);
      }
      if (id === undefined) throw new Error("no routine");

      const changes: Change[] = [];
      if (config.sandbox !== "claude-cloud") changes.push([["sandbox"], "claude-cloud"]);
      if (config.cloud.routine !== id) changes.push([["cloud", "routine"], id]);
      if ((config.cloud.token_env ?? ROUTINE_TOKEN_ENV) !== name)
        changes.push([["cloud", "token_env"], name]);
      if (changes.length) {
        await writeInside(root, CONFIG, editConfig(repo.configText, changes));
        changed.push(repo);
        say(`  updated ${join(root, CONFIG)}`);
      }
      if (token) ready.push({ repo, routine: { id, token } });
      else {
        toLoad = true;
        say(`  ${path} can't be tested here: ${name} isn't loaded in this terminal`);
      }
    }
  } catch (err) {
    if (!(err instanceof Cancelled)) throw err;
    say("Stopped. What was saved stays, and running this again carries on from there.");
    nextSteps(say, changed, toLoad ? file : undefined);
    return false;
  }

  let ok = true;
  const count = ready.length;
  const test = await (async () =>
    count > 0 &&
    (await ask.confirm(
      `Test ${count === 1 ? "it" : `all ${String(count)}`} now? That starts ${count === 1 ? "one short Claude session" : "one short Claude session for each"}, which runs the project's check`,
      true,
    )))().catch((err: unknown) => {
    if (err instanceof Cancelled) return false;
    throw err;
  });
  if (test) {
    const tryOne =
      deps.test ??
      (async (project: ProjectSpec, opts: Omit<TrialOptions, "cloneUrl">) => {
        const c = await connectOne(
          { forge: project.forge, path: project.path },
          exec,
          env,
          opts.say,
        );
        return tryRoutine(c.exec, { ...opts, cloneUrl: c.hosts.forge.cloneUrl });
      });
    const passed = await Promise.all(
      ready.map(async ({ repo, routine }) => {
        const { config, project } = repo;
        const tell = (line: string): void => {
          say(`  ${project.path}: ${line}`);
        };
        try {
          const trial = await tryOne(project, {
            routine,
            config,
            env,
            say: tell,
          });
          return report(trial, config, tell);
        } catch (err) {
          tell(`the test failed. ${err instanceof Error ? err.message : String(err)}`);
          return false;
        }
      }),
    );
    ok = passed.every(Boolean);
    if (!ok) say("Run this again to test again, or to replace a routine or token.");
  }
  nextSteps(say, changed, toLoad ? file : undefined);
  return ok;
}

const lastLines = (text: string): string => text.trim().split("\n").slice(-10).join("\n    ");

/** Says what a test showed. True if the project is ready for a ticket. */
function report(trial: Trial, config: Config, say: (line: string) => void): boolean {
  const { check, sessionUrl } = trial;
  if (!trial.answered) {
    say(
      `nothing came back in time. Check the routine's repository, prompt and environment, and see ${sessionUrl}`,
    );
    return false;
  }
  if (trial.stopped) {
    say(`the session stopped: ${trial.stopped}`);
    return false;
  }
  if (trial.failed !== undefined) {
    say(
      `connected, but the project's container didn't start there:\n    ${lastLines(trial.failed)}`,
    );
    return false;
  }
  if (!check) {
    say(
      `works. ${config.check} isn't on ${config.base} yet, so the session couldn't run it: test again once it is`,
    );
    return true;
  }
  if (check.code === 0) {
    say("works, and the project's check passes there");
    return true;
  }
  say(
    `connected, but the project's check ${check.timedOut ? "ran out of time" : "fails"} there. The environment may be missing something it needs:\n    ${lastLines(check.output)}`,
  );
  return false;
}

function nextSteps(say: (line: string) => void, changed: readonly Repo[], file?: string): void {
  if (!changed.length && !file) return;
  say("");
  say("Next:");
  for (const { root, config } of changed)
    say(`  Commit ${join(root, CONFIG)}, and get it onto ${config.base}: Ash reads it from there.`);
  if (file) say(`  Load your secrets in each terminal that runs Ash:\n     . "${file}"`);
}
