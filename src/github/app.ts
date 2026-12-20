import { createSign } from "node:crypto";
import type { Exec } from "../util/exec.js";
import { GitHubError, type RepoRef } from "./client.js";

/**
 * Signing in as a GitHub App: a short JWT signed with the App's private key
 * buys an installation token, which lasts an hour. Ash refreshes it a few
 * minutes before it runs out. Its pushes and comments then come from the
 * App's bot, not a person.
 */
export interface AppCredentials {
  appId: string;
  /** The App's private key, PEM. */
  privateKey: string;
}

/** Reads ASH_GITHUB_APP_ID and ASH_GITHUB_APP_PRIVATE_KEY_FILE, or undefined if unset. */
export async function appCredentialsFromEnv(
  env: NodeJS.ProcessEnv,
  readFile: (path: string) => Promise<string>,
): Promise<AppCredentials | undefined> {
  const appId = env.ASH_GITHUB_APP_ID;
  const keyFile = env.ASH_GITHUB_APP_PRIVATE_KEY_FILE;
  if (!appId && !keyFile) return undefined;
  if (!appId || !keyFile) {
    throw new Error(
      "Set both ASH_GITHUB_APP_ID and ASH_GITHUB_APP_PRIVATE_KEY_FILE to use a GitHub App.",
    );
  }
  return { appId, privateKey: await readFile(keyFile) };
}

const b64url = (data: string | Buffer): string => Buffer.from(data).toString("base64url");

/** The JWT GitHub asks an App to sign: valid for nine minutes, backdated one for clock drift. */
export function appJwt(creds: AppCredentials, nowSeconds: number): string {
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = b64url(
    JSON.stringify({ iat: nowSeconds - 60, exp: nowSeconds + 540, iss: creds.appId }),
  );
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${b64url(signer.sign(creds.privateKey))}`;
}

type Fetch = typeof fetch;

/**
 * Installation tokens for one repository's installation, cached until five
 * minutes before they expire. Call it whenever a token is needed.
 */
export function installationTokens(
  creds: AppCredentials,
  repo: RepoRef,
  opts: { fetch?: Fetch; now?: () => number; baseUrl?: string } = {},
): () => Promise<string> {
  const f = opts.fetch ?? fetch;
  const now = opts.now ?? (() => Date.now());
  const base = opts.baseUrl ?? "https://api.github.com";
  let cached: { token: string; expiresAt: number } | undefined;
  let installation: number | undefined;

  const call = async <T>(method: string, path: string): Promise<T> => {
    const res = await f(`${base}${path}`, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${appJwt(creds, Math.floor(now() / 1000))}`,
        "x-github-api-version": "2022-11-28",
        "user-agent": "ash",
      },
    });
    const text = await res.text();
    if (!res.ok) throw new GitHubError(res.status, method, path, text.slice(0, 500));
    return JSON.parse(text) as T;
  };

  return async () => {
    if (cached && cached.expiresAt - now() > 5 * 60_000) return cached.token;
    installation ??= (
      await call<{ id: number }>("GET", `/repos/${repo.owner}/${repo.name}/installation`)
    ).id;
    const t = await call<{ token: string; expires_at: string }>(
      "POST",
      `/app/installations/${String(installation)}/access_tokens`,
    );
    cached = { token: t.token, expiresAt: Date.parse(t.expires_at) };
    return t.token;
  };
}

/**
 * Wraps an Exec so git talks to GitHub with the current token, passed in
 * the environment as an extra header: never on a command line or in a remote URL.
 */
export function withGitToken(execFn: Exec, token: () => Promise<string>): Exec {
  return async (cmd, args, opts = {}) => {
    if (cmd !== "git") return execFn(cmd, args, opts);
    const basic = Buffer.from(`x-access-token:${await token()}`).toString("base64");
    return execFn(cmd, args, {
      ...opts,
      env: {
        ...(opts.env ?? process.env),
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
        GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
      },
    });
  };
}

/** The App's bot login, such as "ash-factory[bot]", which marks its own events. */
export async function appBotLogin(
  creds: AppCredentials,
  opts: { fetch?: Fetch; now?: () => number; baseUrl?: string } = {},
): Promise<string> {
  const f = opts.fetch ?? fetch;
  const now = opts.now ?? (() => Date.now());
  const res = await f(`${opts.baseUrl ?? "https://api.github.com"}/app`, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${appJwt(creds, Math.floor(now() / 1000))}`,
      "x-github-api-version": "2022-11-28",
      "user-agent": "ash",
    },
  });
  const text = await res.text();
  if (!res.ok) throw new GitHubError(res.status, "GET", "/app", text.slice(0, 500));
  return `${(JSON.parse(text) as { slug: string }).slug}[bot]`;
}
