import { appendFile, chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { openCodeModelProblem } from "../agents/opencode.js";
import { routineOf } from "../cloud/cloud.js";
import { DAYTONA_KEY_ENV, PERMISSIONS } from "../daytona/client.js";
import type { ProjectSpec } from "../hosts/resolve.js";
import { agentSettings, ROLES, type Config } from "./config.js";

/** A secret Ash reads from its environment, and how a person gets one. */
export interface Secret {
  name: string;
  how: string;
}

/** The secrets these settings need that aren't in the environment. Only names, never values. */
export function missingSecrets(
  config: Config,
  project: ProjectSpec | undefined,
  env: NodeJS.ProcessEnv,
): Secret[] {
  const cloud = config.sandbox === "claude-cloud";
  const missing: Secret[] = [];
  const need = (name: string, how: string): void => {
    if (!env[name]) missing.push({ name, how });
  };
  if (cloud)
    need(
      routineOf(config.cloud, env).tokenEnv,
      "run `ash cloud-setup`, which helps you make the routine and saves its token",
    );
  else {
    const agents = ROLES.map((r) => agentSettings(config, r));
    if (agents.some((a) => a.provider === "claude-code") && !env.ANTHROPIC_API_KEY)
      need(
        "CLAUDE_CODE_OAUTH_TOKEN",
        "run `claude setup-token`, for a Claude subscription (or set ANTHROPIC_API_KEY instead)",
      );
    const paid = (model?: string): boolean =>
      !openCodeModelProblem(model) && !model?.endsWith("-free") && model !== "opencode/big-pickle";
    if (agents.some((a) => a.provider === "opencode" && !a.endpoint && paid(a.model)))
      need("OPENCODE_API_KEY", "create a key in OpenCode's Console, at opencode.ai");
  }
  if (config.sandbox === "daytona")
    need(
      DAYTONA_KEY_ENV,
      `create an API key at app.daytona.com with the permissions ${PERMISSIONS.join(", ")}`,
    );
  if (project?.forge === "gitlab")
    need("GITLAB_TOKEN", "create an access token with the api scope, in GitLab's settings");
  if (project?.forge === "bitbucket")
    need(
      "BITBUCKET_TOKEN",
      "create an API token with scopes for Bitbucket, at id.atlassian.com/manage-profile/security/api-tokens: read and write for repositories and pull requests",
    );
  if (project?.forge === "azure" || project?.tickets?.kind === "azure") {
    const code = project.forge === "azure" ? "Code (Read & write), " : "";
    need(
      "AZURE_DEVOPS_TOKEN",
      `create a personal access token for your organisation, in Azure DevOps' user settings, with the scopes ${code}Work Items (Read & write), Identity (Read) and Project and Team (Read)`,
    );
  }
  if (project?.tickets?.kind === "linear")
    need("LINEAR_API_KEY", "create a personal API key, in Linear's settings");
  if (project?.tickets?.kind === "jira") {
    need("JIRA_URL", "your Jira site's address, such as https://acme.atlassian.net");
    need("JIRA_EMAIL", "the email address of the Atlassian account the token belongs to");
    need(
      "JIRA_API_TOKEN",
      "create an API token without scopes, at id.atlassian.com/manage-profile/security/api-tokens",
    );
  }
  return missing;
}

/** The start of the tokens and keys Ash's services give out. */
const TOKENS =
  /sk-ant-|[A-Za-z0-9]{50,}AZDO[A-Za-z0-9]{4}|sk-proj-|gh[pousr]_[A-Za-z0-9]{8}|github_pat_|glpat-|lin_api_|ATATT3|-----BEGIN|xox[abpr]-/;

/** Whether text holds something that must not go in a file people commit. */
export const looksSecret = (text: string): boolean => TOKENS.test(text);

export const secretsFile = (env: NodeJS.ProcessEnv): string =>
  join(env.ASH_HOME ?? join(homedir(), ".ash"), "secrets.env");

/**
 * Makes the file secrets go in, readable by its owner only, with an empty
 * line to fill in for each. A file that is already there is never opened.
 */
export async function createSecretsFile(
  path: string,
  secrets: readonly Secret[],
): Promise<boolean> {
  const text = [
    "# Secrets for Ash on this machine. Never commit this file or paste it anywhere.",
    ...secrets.flatMap((s) => [`# ${s.how}`, `export ${s.name}=''`]),
    "",
  ].join("\n");
  await mkdir(join(path, ".."), { recursive: true });
  try {
    await writeFile(path, text, { mode: 0o600, flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
  await chmod(path, 0o600);
  return true;
}

/** The names of the variables a secrets file gives a value. Their values go nowhere. */
export async function savedNames(path: string): Promise<Set<string>> {
  const text = await readFile(path, "utf8").catch((err: unknown) => {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw err;
  });
  const names = new Set<string>();
  // The last line for a name is the one that counts when the file is loaded.
  for (const [, name, value] of text.matchAll(/^[ \t]*(?:export[ \t]+)?(\w+)=(.*)$/gm))
    if (name && value !== undefined)
      names[/^(''|"")?\s*(#.*)?$/.test(value) ? "delete" : "add"](name);
  return names;
}

/**
 * Adds one secret to the end of the secrets file, which only its owner can
 * then read. A line already there for the same name stays, and no longer counts.
 */
export async function saveSecret(path: string, name: string, value: string): Promise<void> {
  // It becomes a line of shell that people load.
  if (!/^\w+$/.test(name) || !/^[\w.-]+$/.test(value))
    throw new Error(`${name} can't be saved: it has characters a token doesn't have`);
  await mkdir(join(path, ".."), { recursive: true });
  // Made private before the secret goes in.
  await appendFile(path, "", { mode: 0o600 });
  await chmod(path, 0o600);
  await appendFile(path, `\nexport ${name}='${value}'\n`);
}
