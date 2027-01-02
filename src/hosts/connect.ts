import { readFile } from "node:fs/promises";
import {
  appBotLogin,
  appCredentialsFromEnv,
  installationTokens,
  withGitToken,
  type AppCredentials,
} from "../github/app.js";
import { Bitbucket, BITBUCKET_URL, BitbucketHost, GIT_USER } from "../bitbucket/host.js";
import { BitbucketRepoMaker } from "../bitbucket/repos.js";
import { FilesTracker } from "../files/tracker.js";
import { GitHub, resolveToken } from "../github/client.js";
import { GitHubHost } from "../github/host.js";
import { GitHubRepoMaker } from "../github/repos.js";
import { GitLab, GitLabHost } from "../gitlab/host.js";
import { GitLabRepoMaker } from "../gitlab/repos.js";
import { Jira, jiraSite, JiraTracker } from "../jira/host.js";
import { Linear, LinearTracker } from "../linear/host.js";
import { BOARD_ADDRESS_RULE, boardAddress } from "../board/address.js";
import { BoardError, type Board } from "../board/board.js";
import { accessNeeded, GitHubBoard } from "../board/github.js";
import type { Exec } from "../util/exec.js";
import { basicAuth, withGitHeader } from "../util/git-auth.js";
import { retryingFetch, withRetries } from "../util/retry.js";
import { sameTracker, type Elsewhere } from "./links.js";
import {
  parseTicketsIn,
  projectName,
  splitPath,
  ticketsName,
  whyNoTickets,
  type ProjectSpec,
  type TicketsIn,
} from "./resolve.js";
import type { Sharing } from "./sharing.js";
import { once } from "./trust.js";
import type { Forge, Hosts, RepoMaker, Tracker } from "./types.js";

export interface Connected {
  projects: Hosts[];
  /** For each project, whether its repository exists, and creating it. For planning. */
  repos: RepoMaker[];
  /** Signs in to a project board by its address. */
  board: (url: string) => Promise<Board>;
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
 * - Bitbucket Cloud: BITBUCKET_TOKEN, an API token with scopes.
 * - Linear: LINEAR_API_KEY.
 * - Jira Cloud: JIRA_EMAIL and JIRA_API_TOKEN, on the site at JIRA_URL.
 * - Markdown files: nothing, as they are on this machine.
 * - A project board: ASH_BOARD_TOKEN, else the sign-in for the tool it is in.
 */
export async function connect(
  specs: readonly ProjectSpec[],
  baseExec: Exec,
  env: NodeJS.ProcessEnv = process.env,
  log: (line: string) => void = () => undefined,
): Promise<Connected> {
  let exec = baseExec;
  const fetchFn = retryingFetch({ log });
  const onGitHub = (token: string | (() => Promise<string>)): GitHub =>
    new GitHub(token, undefined, fetchFn);
  const gitlabUrl = (env.GITLAB_URL ?? "https://gitlab.com").replace(/\/+$/, "");
  const appCreds = once(() => appCredentialsFromEnv(env, (p) => readFile(p, "utf8")));
  const personal = once(async () => onGitHub(await resolveToken(env)));
  const gitlab = (): GitLab => {
    const token = env.GITLAB_TOKEN;
    if (!token)
      throw new Error("No GitLab token: set GITLAB_TOKEN to an access token with the api scope.");
    return new GitLab(token, gitlabUrl, fetchFn);
  };
  const linear = (): Linear => {
    const key = env.LINEAR_API_KEY;
    if (!key) throw new Error("No Linear key: set LINEAR_API_KEY to a personal API key.");
    return new Linear(key, undefined, fetchFn);
  };
  const jiraUrl = env.JIRA_URL ? jiraSite(env.JIRA_URL) : undefined;
  const jira = (): Jira => {
    const { JIRA_EMAIL: email, JIRA_API_TOKEN: token } = env;
    if (!jiraUrl || !email || !token) {
      throw new Error(
        "No Jira sign-in: set JIRA_URL to your site, such as https://acme.atlassian.net, and JIRA_EMAIL and JIRA_API_TOKEN to an account's email and API token.",
      );
    }
    return new Jira(jiraUrl, email, token, fetchFn);
  };

  let app: AppCredentials | undefined;
  let gh: GitHub | undefined;
  let gl: GitLab | undefined;
  let ln: Linear | undefined;
  let jr: Jira | undefined;
  /** A tracker that holds only tickets, signed in to when it is first needed. */
  const ticketsIn = ({ kind, key }: TicketsIn, sharing?: Sharing): Tracker =>
    kind === "linear"
      ? new LinearTracker((ln ??= linear()), key, log, sharing)
      : kind === "jira"
        ? new JiraTracker((jr ??= jira()), key, log, sharing)
        : new FilesTracker(key, { log });
  /** Files say which project each ticket is for, so they need its name even when it is the only one. */
  const filesFor = (spec: ProjectSpec, key: string): Tracker => {
    const code = ({ forge, path }: ProjectSpec): string => projectName({ forge, path });
    const all = specs.filter((s) => s.tickets?.kind === "files" && s.tickets.key === key).map(code);
    return new FilesTracker(key, { project: code(spec), all: [...new Set(all)], log });
  };

  const github = specs.filter((s) => s.forge === "github");
  if (github.length) {
    app = await appCreds();
    if (app) {
      const owners = new Set(github.map((s) => splitPath(s.path).owner.toLowerCase()));
      const first = github[0];
      if (!first || owners.size > 1) {
        throw new Error("With a GitHub App, every GitHub project must belong to the same owner.");
      }
      const { owner, repo } = splitPath(first.path);
      const token = installationTokens(app, { owner, name: repo }, { fetch: fetchFn });
      gh = onGitHub(token);
      exec = withGitToken(exec, token);
    } else {
      gh = await personal();
    }
  }

  if (specs.some((s) => s.forge === "gitlab")) {
    gl = gitlab();
    const token = env.GITLAB_TOKEN ?? "";
    // GitLab takes an access token as the password of any user name.
    exec = withGitHeader(exec, `${gl.baseUrl}/`, () => Promise.resolve(basicAuth("oauth2", token)));
  }

  let bb: Bitbucket | undefined;
  if (specs.some((s) => s.forge === "bitbucket")) {
    const token = env.BITBUCKET_TOKEN;
    if (!token)
      throw new Error(
        "No Bitbucket token: set BITBUCKET_TOKEN to an API token with scopes for repositories and pull requests.",
      );
    bb = new Bitbucket(token, fetchFn);
    exec = withGitHeader(exec, `${BITBUCKET_URL}/`, () =>
      Promise.resolve(basicAuth(GIT_USER, token)),
    );
  }

  // Asked for once, the first time someone comments.
  const creds = app;
  const self = creds ? once(() => appBotLogin(creds, { fetch: fetchFn })) : undefined;
  const repos: RepoMaker[] = [];
  /** Trackers a ticket links to that aren't one of the projects, signed in to when first needed. */
  const others = new Map<string, () => Promise<Tracker>>();
  const elsewhere: Elsewhere = {
    gitlabUrl,
    jiraUrl,
    open(name) {
      const own = projects.find((p) => sameTracker(p.tracker.name, name));
      if (own) return Promise.resolve(own.tracker);
      const known = others.get(name.toLowerCase());
      if (known) return known();
      const opened = once(async (): Promise<Tracker> => {
        const tickets = parseTicketsIn(name);
        if (tickets) return ticketsIn(tickets);
        const path = /^gitlab:(.+)$/i.exec(name)?.[1];
        if (path) return new GitLabHost((gl ??= gitlab()), path, log);
        if (!/^[\w.-]+\/[\w.-]+$/.test(name)) throw new Error(`Ash isn't signed in to ${name}`);
        const { owner, repo } = splitPath(name);
        const creds = await appCreds();
        const client = creds
          ? onGitHub(installationTokens(creds, { owner, name: repo }, { fetch: fetchFn }))
          : await personal();
        return new GitHubHost(client, { owner, name: repo }, { log, ...(self ? { self } : {}) });
      });
      others.set(name.toLowerCase(), opened);
      return opened();
    },
  };
  /** The projects whose tickets are in one Linear team or Jira project. */
  const sharing = (spec: ProjectSpec, place: string): Sharing | undefined => {
    const all = specs
      .filter((s) => s.tickets && ticketsName(s.tickets) === place)
      .map((s) => s.path);
    return new Set(all).size > 1 ? { project: spec.path, all } : undefined;
  };
  const projects = specs.map((spec): Hosts => {
    let forge: Forge;
    let own: Tracker | undefined;
    let repo: RepoMaker;
    if (spec.forge === "github" && gh) {
      const { owner, repo: name } = splitPath(spec.path);
      forge = own = new GitHubHost(gh, { owner, name }, { log, ...(self ? { self } : {}) });
      repo = new GitHubRepoMaker(gh, { owner, name }, app !== undefined);
    } else if (spec.forge === "gitlab" && gl) {
      forge = own = new GitLabHost(gl, spec.path, log);
      repo = new GitLabRepoMaker(gl, spec.path);
    } else if (spec.forge === "bitbucket" && bb) {
      forge = new BitbucketHost(bb, spec.path, log);
      repo = new BitbucketRepoMaker(bb, spec.path);
    } else {
      throw new Error(`no ${spec.forge} sign-in for ${spec.path}`);
    }
    const tracker = spec.tickets
      ? spec.tickets.kind === "files"
        ? filesFor(spec, spec.tickets.key)
        : ticketsIn(spec.tickets, sharing(spec, ticketsName(spec.tickets)))
      : own;
    repos.push(repo);
    return {
      // Planning reads code alone, so this fails only once someone wants the tickets.
      get tracker(): Tracker {
        if (!tracker) throw new Error(whyNoTickets(spec) ?? `no tickets for ${spec.path}`);
        return tracker;
      },
      forge,
      elsewhere,
    };
  });
  const board = async (url: string): Promise<Board> => {
    const at = boardAddress(url);
    if (!at) throw new BoardError(`${url} ${BOARD_ADDRESS_RULE}`);
    if (env.ASH_BOARD_TOKEN) return new GitHubBoard(onGitHub(env.ASH_BOARD_TOKEN), at);
    if (app && at.owner === "user") {
      throw new BoardError(
        `Ash signs in as a GitHub App, which can't reach ${at.login}'s own boards. ${accessNeeded("user")}`,
      );
    }
    return new GitHubBoard(gh ?? (await personal()), at);
  };
  // Outside the sign-ins, so that each try has a token that is still good.
  return { projects, repos, board, exec: withRetries(exec, { log }), ...(app ? { app } : {}) };
}

/** Signs in for one project. */
export async function connectOne(
  spec: ProjectSpec,
  baseExec: Exec,
  env: NodeJS.ProcessEnv = process.env,
  log?: (line: string) => void,
): Promise<{ hosts: Hosts; repo: RepoMaker; exec: Exec; board: Connected["board"] }> {
  const c = await connect([spec], baseExec, env, log);
  const hosts = c.projects[0];
  const repo = c.repos[0];
  if (!hosts || !repo) throw new Error("no project to connect");
  return { hosts, repo, exec: c.exec, board: c.board };
}
