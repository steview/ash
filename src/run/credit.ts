import type { Exec } from "../util/exec.js";
import { run } from "../util/exec.js";

/**
 * Reads a commit message and prints it without the lines coding agents add to
 * credit themselves or link their session. People's co-author lines stay.
 */
export const CREDIT_FILTER = `{ grep -viE '^co-authored-by:.*@(anthropic\\.com|opencode\\.ai)>|^claude-session:|generated with \\[(claude code|opencode)\\]' || true; } | git stripspace`;

/**
 * Takes agents' credit lines out of the commits made since `since`, leaving
 * out any that came from `base`. Commits without such lines keep their ids.
 */
export async function dropCredit(
  execFn: Exec,
  workspace: string,
  since: string,
  base: string,
): Promise<void> {
  const git = ["-C", workspace];
  const range = ["HEAD", `^${since}`, `^${base}`];
  const found = await run(execFn, "git", [...git, "rev-list", "--count", ...range]);
  if (found === "0") return;
  await run(
    execFn,
    "git",
    [...git, "filter-branch", "--force", "--msg-filter", CREDIT_FILTER, "--", ...range],
    { env: { ...process.env, FILTER_BRANCH_SQUELCH_WARNING: "1" } },
  );
}
