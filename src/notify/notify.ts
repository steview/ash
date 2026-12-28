import type { Config } from "../project/config.js";

/**
 * Tells people outside GitHub when a run ends: a Slack incoming webhook, or
 * any URL that takes JSON. GitHub stays the record; this is only a nudge, so
 * a failure here is logged and never fails the run.
 */
export interface RunSummary {
  ticket: string;
  title: string;
  outcome: string;
  pullRequest: string | null;
  comment: string | null;
  error: string | null;
  stop: { kind: string; text: string } | null;
}

const WORDS: Record<string, string> = {
  "plan-posted": "posted a plan for review",
  "pr-opened": "opened a pull request",
  "draft-pr-opened": "opened a draft pull request that needs a person",
  "pr-updated": "updated its pull request",
  stopped: "stopped and needs a person",
  "no-changes": "made no changes",
  "rules-proposed": "proposed rules it learnt from a review",
  failed: "failed",
};

/** One line for people: what happened and where to look. */
export function summaryLine(r: RunSummary): string {
  const what = WORDS[r.outcome] ?? r.outcome;
  const link = r.pullRequest ?? r.comment;
  const why =
    r.stop && r.outcome !== "pr-opened"
      ? ` (${r.stop.kind}: ${firstLine(r.stop.text)})`
      : r.error
        ? ` (${firstLine(r.error)})`
        : "";
  return `Ash ${what} on ${r.ticket} "${r.title}"${why}${link ? `: ${link}` : ""}`;
}

const firstLine = (t: string): string => {
  const line = t.split("\n")[0] ?? "";
  return line.length > 200 ? `${line.slice(0, 197)}...` : line;
};

/** The request each kind of target gets. */
export function payload(type: "slack" | "webhook", r: RunSummary): unknown {
  return type === "slack"
    ? { text: summaryLine(r) }
    : { event: "run.finished", text: summaryLine(r), ...r };
}

/** Sends a finished run to every target that wants its outcome. Returns lines to log. */
export async function notifyRun(
  config: Pick<Config, "notify">,
  r: RunSummary,
  env: NodeJS.ProcessEnv,
  post: (url: string, body: unknown) => Promise<number> = postJson,
): Promise<string[]> {
  const lines: string[] = [];
  for (const target of config.notify) {
    if (target.on.length && !target.on.includes(r.outcome)) continue;
    const url = env[target.url_env];
    if (!url) {
      lines.push(`Not notifying ${target.type}: ${target.url_env} isn't set`);
      continue;
    }
    try {
      const status = await post(url, payload(target.type, r));
      lines.push(
        status < 300
          ? `Notified ${target.type}`
          : `Notifying ${target.type} failed with ${String(status)}`,
      );
    } catch (err) {
      lines.push(
        `Notifying ${target.type} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return lines;
}

async function postJson(url: string, body: unknown): Promise<number> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": "ash" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  return res.status;
}
