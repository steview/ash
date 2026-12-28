import { readFile } from "node:fs/promises";
import {
  appBotLogin,
  appCredentialsFromEnv,
  installationTokens,
  withGitToken,
  type AppCredentials,
} from "../github/app.js";
import { GitHub, resolveToken } from "../github/client.js";
import { GitHubHost } from "../github/host.js";
import { GitLab, GitLabHost } from "../gitlab/host.js";
import { Linear, LinearTracker } from "../linear/host.js";
import type { Exec } from "../util/exec.js";
import { basicAuth, withGitHeader } from "../util/git-auth.js";
import { splitPath, type ProjectSpec } from "./resolve.js";
import { once } from "./trust.js";
import type { Hosts } from "./types.js";

export interface Connected {
  projects: Hosts[];
  /** Runs git with each forge's token where Ash holds one. */
  exec: Exec;
  /** Set when Ash signs in to GitHub as an App. */
  app?: AppCredentials;
}

/**
 * Signs in to every host the projects need, from the environment:
 *
 * - GitHub: a GitHub App (ASH_GITHUB_APP_ID and ASH_GITHUB_APP_PRIVATE_KEY_FILE),
 *   else GITHUB_TOKEN, GH_TOKEN or the GitHub CLI's login.
 * - GitLab: GITLAB_TOKEN, on gitlab.com or the instance at GITLAB_URL.
 * - Linear: LINEAR_API_KEY.
 */
export async function connect(
  specs: readonly ProjectSpec[],
  baseExec: Exec,
  env: NodeJS.ProcessEnv = process.env,
  log: (line: string) => void = () => undefined,
): Promise<Connected> {
  let exec = baseExec;
  let app: AppCredentials | undefined;
  let gh: GitHub | undefined;
  let gl: GitLab | undefined;
  let ln: Linear | undefined;

  const github = specs.filter((s) => s.forge === "github");
  if (github.length) {
    app = await appCredentialsFromEnv(env, (p) => readFile(p, "utf8"));
    if (app) {
      const owners = new Set(github.map((s) => splitPath(s.path).owner.toLowerCase()));
      const first = github[0];
      if (!first || owners.size > 1) {
        throw new Error("With a GitHub App, every GitHub project must belong to the same owner.");
      }
      const { owner, repo } = splitPath(first.path);
      const token = installationTokens(app, { owner, name: repo });
      gh = new GitHub(token);
      exec = withGitToken(exec, token);
    } else {
      gh = new GitHub(await resolveToken(env));
    }
  }

  if (specs.some((s) => s.forge === "gitlab")) {
    const token = env.GITLAB_TOKEN;
    if (!token)
      throw new Error("No GitLab token: set GITLAB_TOKEN to an access token with the api scope.");
    gl = new GitLab(token, env.GITLAB_URL ?? "https://gitlab.com");
    // GitLab takes an access token as the password of any user name.
    exec = withGitHeader(exec, `${gl.baseUrl}/`, () => Promise.resolve(basicAuth("oauth2", token)));
  }

  if (specs.some((s) => s.linearTeam)) {
    const key = env.LINEAR_API_KEY;
    if (!key) throw new Error("No Linear key: set LINEAR_API_KEY to a personal API key.");
    ln = new Linear(key);
  }

  // Asked for once, the first time someone comments.
  const creds = app;
  const self = creds ? once(() => appBotLogin(creds)) : undefined;
  const projects = specs.map((spec): Hosts => {
    let forge: GitHubHost | GitLabHost;
    if (spec.forge === "github" && gh) {
      const { owner, repo } = splitPath(spec.path);
      forge = new GitHubHost(gh, { owner, name: repo }, { log, ...(self ? { self } : {}) });
    } else if (spec.forge === "gitlab" && gl) {
      forge = new GitLabHost(gl, spec.path, log);
    } else {
      throw new Error(`no ${spec.forge} sign-in for ${spec.path}`);
    }
    const tracker = spec.linearTeam && ln ? new LinearTracker(ln, spec.linearTeam, log) : forge;
    return { tracker, forge };
  });
  return { projects, exec, ...(app ? { app } : {}) };
}

/** Signs in for one project. */
export async function connectOne(
  spec: ProjectSpec,
  baseExec: Exec,
  env: NodeJS.ProcessEnv = process.env,
  log?: (line: string) => void,
): Promise<{ hosts: Hosts; exec: Exec }> {
  const c = await connect([spec], baseExec, env, log);
  const hosts = c.projects[0];
  if (!hosts) throw new Error("no project to connect");
  return { hosts, exec: c.exec };
}
