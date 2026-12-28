/**
 * Reads a commit message and prints it without the lines coding agents add to
 * credit themselves or link their session. People's co-author lines stay.
 */
export const CREDIT_FILTER = `{ grep -viE '^co-authored-by:.*@(anthropic\\.com|opencode\\.ai)>|^claude-session:|generated with \\[(claude code|opencode)\\]' || true; } | git stripspace`;

/**
 * Takes agents' credit lines out of the commits made since `since`, leaving
 * out any that came from `base`. Commits without such lines keep their ids.
 * `git` runs in the workspace.
 */
export async function dropCredit(
  git: (...args: string[]) => Promise<string>,
  since: string,
  base: string,
): Promise<void> {
  const range = ["HEAD", `^${since}`, `^${base}`];
  if ((await git("rev-list", "--count", ...range)) === "0") return;
  await git("filter-branch", "--force", "--msg-filter", CREDIT_FILTER, "--", ...range);
}
