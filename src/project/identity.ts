import type { Exec } from "../util/exec.js";
import type { Config } from "./config.js";

/** Who this machine's Ash commits as, whatever the project says. */
export const COMMIT_NAME_ENV = "ASH_COMMIT_NAME";
export const COMMIT_EMAIL_ENV = "ASH_COMMIT_EMAIL";
/** Whether agents may credit themselves in commits, whatever the project says: true or false. */
export const CREDIT_AGENT_ENV = "ASH_COMMIT_CREDIT_AGENT";

export interface Identity {
  name: string;
  email: string;
}

/** What git takes as a name or email: one line, without the brackets that delimit them. */
export const COMMIT_NAME = /^[^<>\r\n]*[^<>\s][^<>\r\n]*$/;
export const COMMIT_EMAIL = /^[^\s<>@]+@[^\s<>@]+$/;

/**
 * The name and email someone chose for Ash's commits: this machine's
 * environment first, then `commits` in `.ash/config.yml`. Either can be unset.
 */
export function chosenIdentity(
  commits: Config["commits"],
  env: NodeJS.ProcessEnv,
): Partial<Identity> {
  const name = env[COMMIT_NAME_ENV] || commits.name;
  const email = env[COMMIT_EMAIL_ENV] || commits.email;
  if (name && !COMMIT_NAME.test(name)) {
    throw new Error(`${COMMIT_NAME_ENV} isn't a name git can use`);
  }
  if (email && !COMMIT_EMAIL.test(email)) {
    throw new Error(`${COMMIT_EMAIL_ENV} isn't an email address`);
  }
  return { ...(name ? { name } : {}), ...(email ? { email } : {}) };
}

/** Whether commits keep the lines agents add to credit themselves. */
export function creditsAgent(commits: Config["commits"], env: NodeJS.ProcessEnv): boolean {
  const set = env[CREDIT_AGENT_ENV];
  if (!set) return commits.credit_agent;
  if (set !== "true" && set !== "false") {
    throw new Error(`${CREDIT_AGENT_ENV} must be true or false`);
  }
  return set === "true";
}

/** Who Ash commits as here: what was chosen, then the machine's global git identity, then Ash. */
export async function commitIdentity(
  execFn: Exec,
  commits: Config["commits"],
  env: NodeJS.ProcessEnv,
): Promise<Identity> {
  const chosen = chosenIdentity(commits, env);
  const global = async (key: string): Promise<string> =>
    (await execFn("git", ["config", "--global", key])).stdout.trim();
  return {
    name: chosen.name ?? ((await global("user.name")) || "Ash"),
    email: chosen.email ?? ((await global("user.email")) || "ash@localhost"),
  };
}
