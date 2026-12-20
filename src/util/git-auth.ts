import type { Exec } from "./exec.js";

/**
 * Wraps an Exec so git sends an extra header to one site, such as a token
 * for GitHub or GitLab. The header goes in the environment as git config:
 * never on a command line or in a remote URL. Wrappers stack, one site each.
 */
export function withGitHeader(execFn: Exec, site: string, header: () => Promise<string>): Exec {
  return async (cmd, args, opts = {}) => {
    if (cmd !== "git") return execFn(cmd, args, opts);
    const env = opts.env ?? process.env;
    const i = Number(env.GIT_CONFIG_COUNT ?? "0") || 0;
    return execFn(cmd, args, {
      ...opts,
      env: {
        ...env,
        GIT_CONFIG_COUNT: String(i + 1),
        [`GIT_CONFIG_KEY_${String(i)}`]: `http.${site}.extraheader`,
        [`GIT_CONFIG_VALUE_${String(i)}`]: await header(),
      },
    });
  };
}

/** A basic-auth header for git over HTTPS, as forges accept for tokens. */
export function basicAuth(user: string, token: string): string {
  return `AUTHORIZATION: basic ${Buffer.from(`${user}:${token}`).toString("base64")}`;
}
