import { createHash } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { limitName, percent } from "../agents/usage.js";
import type { DaemonStatus, Waiting } from "./daemon.js";
import { clock } from "./guard.js";
import { duration } from "./ledger.js";
import type { LedgerRow, LimitReading } from "./store.js";

/**
 * A read-only page showing what `ash serve` is doing. It names private tickets,
 * so only this machine can open it: it listens on the loopback address, and
 * answers only when asked for by a loopback name, which stops a website from
 * reaching it by pointing its own name at this machine.
 */

export interface StatusView {
  now: Date;
  projects: readonly string[];
  maxRuns: number;
  daemon: DaemonStatus;
  /** Queued and running runs, oldest first. */
  active: readonly LedgerRow[];
  /** The runs that finished last, latest first. */
  finished: readonly LedgerRow[];
  limits: readonly LimitReading[];
  /** The last thing each running ticket said, by its key. */
  activity: ReadonlyMap<string, string>;
}

export interface StatusPage {
  url: string;
  close: () => void;
}

/** Reads `--status-port`: a port, or `off`. Undefined means off. */
export function parseStatusPort(text: string): number | undefined {
  if (text === "off") return undefined;
  const port = Number(text);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("--status-port must be a port from 1 to 65535, or off");
  return port;
}

const LOOPBACK = "127.0.0.1";
const REFRESH_SECS = 10;

/** Whether a Host header names this machine itself, on any port, so an SSH tunnel works too. */
export const isLoopbackHost = (host: string | undefined): boolean =>
  /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host ?? "");

/**
 * Starts the page. A port that can't be had is logged and Ash carries on
 * without the page: it is never worth stopping work for.
 */
export function startStatusPage(opts: {
  port: number;
  read: () => StatusView;
  log: (line: string) => void;
}): Promise<StatusPage | undefined> {
  const server = createServer((req, res) => {
    if (!isLoopbackHost(req.headers.host)) {
      send(res, 403, "Ash's status page only answers to localhost.\n");
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      send(res, 405, "This page is read-only.\n");
      return;
    }
    if (req.url?.split("?")[0] !== "/") {
      send(res, 404, "Not found.\n");
      return;
    }
    let html: string;
    try {
      html = renderStatus(opts.read());
    } catch (err) {
      opts.log(`status page: ${err instanceof Error ? err.message : String(err)}`);
      send(res, 500, "Ash couldn't read its status. Its log says why.\n");
      return;
    }
    send(res, 200, html, "text/html");
  });
  return new Promise((resolve) => {
    server.on("error", (err) => {
      opts.log(
        `No status page: ${err.message}. Ash carries on without it; --status-port picks another port.`,
      );
      resolve(undefined);
    });
    server.listen(opts.port, LOOPBACK, () => {
      const url = `http://${LOOPBACK}:${String((server.address() as AddressInfo).port)}`;
      opts.log(`Status page: ${url} (this machine only)`);
      resolve({
        url,
        close: () => {
          server.close();
          server.closeAllConnections();
        },
      });
    });
    server.unref();
  });
}

function send(res: ServerResponse, status: number, body: string, type = "text/plain"): void {
  res
    .writeHead(status, {
      "content-type": `${type}; charset=utf-8`,
      "cache-control": "no-store",
      "content-security-policy": `default-src 'none'; style-src 'sha256-${STYLE_HASH}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      "cross-origin-resource-policy": "same-origin",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      connection: "close",
    })
    .end(body);
}

const STYLE = `
:root { color-scheme: light dark; --ink: #1c1d1f; --soft: #5d6066; --line: #dfe1e4; --page: #f7f7f5; --card: #fff; --link: #1a5fb4; --act: #9a4a00; --bad: #b3261e; }
@media (prefers-color-scheme: dark) { :root { --ink: #ececee; --soft: #a5a8ae; --line: #36383c; --page: #17181a; --card: #1f2023; --link: #8ab8f5; --act: #f0a860; --bad: #f2938c; } }
* { box-sizing: border-box; }
body { margin: 0 auto; max-width: 60rem; padding: 1.5rem 1rem 3rem; background: var(--page); color: var(--ink); font: 1rem/1.5 system-ui, sans-serif; }
h1 { margin: 0; font-size: 1.5rem; }
h2 { margin: 2rem 0 .5rem; font-size: 1.1rem; }
p { margin: .25rem 0; }
a { color: var(--link); }
ul { margin: 0; padding: 0; list-style: none; background: var(--card); border: 1px solid var(--line); border-radius: .5rem; }
li { padding: .7rem 1rem; overflow-wrap: anywhere; }
li + li { border-top: 1px solid var(--line); }
.top { display: flex; flex-wrap: wrap; gap: 0 1rem; justify-content: space-between; }
.top > :first-child { flex: 1 1 18rem; font-weight: 600; }
.soft { color: var(--soft); font-size: .9rem; }
.act { color: var(--act); }
.bad { color: var(--bad); }
.note { margin: 1rem 0 0; padding: .7rem 1rem; border: 1px solid currentColor; border-radius: .5rem; overflow-wrap: anywhere; }
meter { display: block; width: 100%; height: 1rem; margin: .3rem 0; }
`;
const STYLE_HASH = createHash("sha256").update(STYLE).digest("base64");

const escape = (text: string): string =>
  text.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c,
  );

/** The first line, cut to a length that fits a row. */
const brief = (text: string): string => {
  const line = text.trim().split("\n")[0] ?? "";
  return line.length > 240 ? `${line.slice(0, 237)}...` : line;
};

/** A link, or only its text if the address isn't a web one. */
const link = (text: string, url: string | null): string =>
  url && /^https?:\/\//i.test(url) ? `<a href="${escape(url)}">${escape(text)}</a>` : escape(text);

const OUTCOMES: Record<string, string> = {
  "plan-posted": "Posted a plan",
  waiting: "Nothing to do yet",
  stopped: "Stopped with a question",
  "pr-opened": "Opened a pull request",
  "draft-pr-opened": "Opened a draft pull request",
  "pr-updated": "Updated its pull request",
  "no-changes": "Made no changes",
  tried: "Tried, without publishing",
  "rules-proposed": "Proposed rules",
  "nothing-learnt": "Nothing to learn",
  interrupted: "Interrupted: a code host or tracker didn't answer",
  failed: "Failed",
  "cut-off": "Cut off when Ash stopped. Ash carries on with it",
  abandoned: "Cut off when Ash stopped",
  cancelled: "Dropped from the queue",
};

const count = (n: number, one: string, many = `${one}s`): string =>
  `${String(n)} ${n === 1 ? one : many}`;

const ago = (from: string | Date, now: Date): string =>
  `${roughly(now.getTime() - new Date(from).getTime())} ago`;

function roughly(ms: number): string {
  const mins = Math.floor(Math.max(0, ms) / 60_000);
  if (mins < 1) return "under a minute";
  if (mins < 60) return count(mins, "minute");
  const hours = Math.floor(mins / 60);
  return hours < 48 ? count(hours, "hour") : count(Math.floor(hours / 24), "day");
}

/** One entry: its heading and a note on the right, then lines of HTML under it. */
const item = (heading: string, right: string, ...lines: string[]): string =>
  `<li><div class="top"><span>${heading}</span><span class="soft">${escape(right)}</span></div>${lines
    .filter(Boolean)
    .map((l) => `<p>${l}</p>`)
    .join("")}</li>`;

const section = (title: string, items: readonly string[], none: string): string =>
  `<section><h2>${escape(title)}</h2>${items.length ? `<ul>${items.join("")}</ul>` : `<p class="soft">${escape(none)}</p>`}</section>`;

const waitingItem = (style: string) => (w: Waiting) =>
  item(link(w.title, w.url), w.key, `<span class="${style}">${escape(w.why)}</span>`);

const runTitle = (r: LedgerRow): string => link(r.title ?? r.ticket, r.url);
const runKey = (r: LedgerRow): string => (r.title === null ? "" : r.ticket);

function finishedItem(r: LedgerRow, now: Date): string {
  const outcome = r.outcome ?? "";
  const facts = [
    r.endedAt ? ago(r.endedAt, now) : "",
    r.startedAt ? `took ${duration(r.startedAt, r.endedAt, now)}` : "",
    r.costUsd === null ? "" : `$${r.costUsd.toFixed(2)} at API prices`,
  ].filter(Boolean);
  return item(
    runTitle(r),
    runKey(r),
    `<span${outcome === "failed" ? ' class="bad"' : ""}>${link(OUTCOMES[outcome] ?? outcome, r.pullRequest)}</span> <span class="soft">${escape(facts.join(", "))}</span>`,
    r.error ? `<span class="soft">${escape(brief(r.error))}</span>` : "",
  );
}

function limitItem(l: LimitReading, now: Date): string {
  const spent = l.exhausted ? "Used up" : `${percent(l.used)} spent`;
  const name = limitName(l.name);
  return item(
    escape(`${name.charAt(0).toUpperCase()}${name.slice(1)} limit`),
    spent,
    `<meter min="0" max="1" high="0.9" optimum="0" value="${String(l.exhausted ? 1 : Math.min(1, l.used))}">${spent}</meter><span class="soft">${escape(`Resets ${clock(new Date(l.resetsAt))}. Read ${ago(l.readAt, now)}.`)}</span>`,
  );
}

/** The whole page. It has no scripts: the browser reloads it. */
export function renderStatus(v: StatusView): string {
  const { now, daemon } = v;
  const running = v.active.filter((r) => r.state === "running");
  const queued = v.active.filter((r) => r.state === "queued");
  const summary = `${String(running.length)} running, ${String(daemon.waiting.length)} waiting for you`;
  const notes = [
    daemon.stopping
      ? "Ash is stopping. Runs in progress will finish, and nothing new will start."
      : "",
    daemon.pause
      ? `New tickets are paused until ${clock(daemon.pause.until)}: ${daemon.pause.why}.`
      : "",
  ].filter(Boolean);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="${String(REFRESH_SECS)}">
<title>${escape(summary)} - Ash</title>
<style>${STYLE}</style>
</head>
<body>
<header>
<h1>${escape(summary)}</h1>
<p class="soft">Ash is watching ${escape(v.projects.join(", "))}. ${daemon.polledAt ? `Last checked for changes ${escape(ago(daemon.polledAt, now))}.` : "Checking for changes for the first time."}</p>
${notes.map((n) => `<p class="note act">${escape(n)}</p>`).join("\n")}
${daemon.problems.map((p) => `<p class="note bad">${escape(brief(p))}</p>`).join("\n")}
</header>
<main>
${section("Waiting for you", daemon.waiting.map(waitingItem("act")), "Nothing needs you.")}
${daemon.ci.length ? section("CI on open pull requests", daemon.ci.map(waitingItem("soft")), "") : ""}
${section(
  `Running (${String(running.length)} of at most ${String(v.maxRuns)})`,
  running.map((r) =>
    item(
      runTitle(r),
      runKey(r),
      `${escape(brief(v.activity.get(r.ticket) ?? "Starting"))} <span class="soft">${escape(`${duration(r.startedAt, null, now)} so far`)}</span>`,
    ),
  ),
  "Nothing is running.",
)}
${section(
  "Not started yet",
  [
    ...queued.map((r) =>
      item(
        runTitle(r),
        runKey(r),
        `<span class="soft">${daemon.pause ? "Queued until the pause ends" : "Queued: starts when there is room"}</span>`,
      ),
    ),
    ...daemon.held.map((w) => waitingItem("soft")({ ...w, why: `Not starting: ${w.why}` })),
  ],
  "Nothing is queued.",
)}
${section(
  "Recent outcomes",
  v.finished.map((r) => finishedItem(r, now)),
  "No runs have finished yet.",
)}
${section(
  "Usage",
  v.limits.map((l) => limitItem(l, now)),
  "No agent has reported a usage limit yet. Only Claude subscriptions report them.",
)}
</main>
</body>
</html>
`;
}
