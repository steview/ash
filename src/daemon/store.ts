import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createRequire } from "node:module";
import type { DatabaseSync as Db } from "node:sqlite";
import { isWeekly, type AgentUsage, type UsageLimit } from "../agents/usage.js";

/**
 * node:sqlite prints an "experimental" warning when it loads. Ash uses only
 * its stable core, so that one warning is hidden; every other warning still shows.
 */
function loadSqlite(): typeof import("node:sqlite") {
  const emit = process.emitWarning.bind(process);
  process.emitWarning = (warning: string | Error, ...rest: unknown[]) => {
    const text = typeof warning === "string" ? warning : warning.message;
    if (text.includes("SQLite is an experimental feature")) return;
    (emit as (w: string | Error, ...r: unknown[]) => void)(warning, ...rest);
  };
  try {
    return createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  } finally {
    process.emitWarning = emit;
  }
}

const { DatabaseSync } = loadSqlite();

/** A run as the control plane records it: from real clocks and real exit states. */
export interface LedgerRow {
  id: number;
  ticket: string;
  /** The ticket's title and address when it was queued. Null in rows from before Ash kept them. */
  title: string | null;
  url: string | null;
  state: "queued" | "running" | "done";
  queuedAt: string;
  startedAt: string | null;
  endedAt: string | null;
  phase: string | null;
  outcome: string | null;
  pullRequest: string | null;
  error: string | null;
  folder: string | null;
  /** What the run would have cost at API prices, if its agents said. */
  costUsd: number | null;
  /** How much of the weekly limit was spent, from 0 to 1, when its last agent finished. */
  weekUsed: number | null;
}

/** A usage limit and when Ash last heard about it. */
export interface LimitReading extends UsageLimit {
  readAt: string;
}

/** How many times Ash starts something again that it was cut off in, in a row. */
export const MAX_CUT_OFFS = 3;

export interface Setbacks {
  all: number;
  /** A code host or tracker couldn't be reached. */
  interrupted: number;
  /** Ash itself stopped or crashed. */
  cutOff: number;
}

/** A try at fixing the CI of a ticket's pull request, at one commit. */
export interface CiAttempt {
  ticket: string;
  pull: number;
  sha: string;
}

interface Row {
  id: number;
  ticket: string;
  title: string | null;
  url: string | null;
  state: LedgerRow["state"];
  queued_at: string;
  started_at: string | null;
  ended_at: string | null;
  phase: string | null;
  outcome: string | null;
  pull_request: string | null;
  error: string | null;
  folder: string | null;
  cost_usd: number | null;
  week_used: number | null;
}

const toLedger = (r: Row): LedgerRow => ({
  id: r.id,
  ticket: r.ticket,
  title: r.title,
  url: r.url,
  state: r.state,
  queuedAt: r.queued_at,
  startedAt: r.started_at,
  endedAt: r.ended_at,
  phase: r.phase,
  outcome: r.outcome,
  pullRequest: r.pull_request,
  error: r.error,
  folder: r.folder,
  costUsd: r.cost_usd,
  weekUsed: r.week_used,
});

/**
 * The control plane's own state, in SQLite. A ticket can have at most one
 * queued or running run: the database enforces it, so a claim is a real lock,
 * not a label.
 */
export class Store {
  private readonly db: Db;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS runs (
        id INTEGER PRIMARY KEY,
        ticket TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'done')),
        queued_at TEXT NOT NULL,
        started_at TEXT,
        ended_at TEXT,
        phase TEXT,
        outcome TEXT,
        pull_request TEXT,
        error TEXT,
        folder TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS one_active_run_per_ticket
        ON runs (ticket) WHERE state IN ('queued', 'running');
      CREATE TABLE IF NOT EXISTS watched (
        project TEXT PRIMARY KEY,
        since TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS limits (
        name TEXT PRIMARY KEY,
        used REAL NOT NULL,
        exhausted INTEGER NOT NULL,
        resets_at TEXT NOT NULL,
        read_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ci_attempts (
        ticket TEXT NOT NULL,
        pull INTEGER NOT NULL,
        sha TEXT NOT NULL,
        run INTEGER NOT NULL,
        PRIMARY KEY (ticket, pull, sha, run)
      );
    `);
    // Columns added since the first release, for ledgers made before them.
    const columns = this.db.prepare("PRAGMA table_info(runs)").all() as unknown as {
      name: string;
    }[];
    for (const column of ["cost_usd REAL", "week_used REAL", "title TEXT", "url TEXT"]) {
      if (columns.some((c) => column.startsWith(`${c.name} `))) continue;
      this.db.exec(`ALTER TABLE runs ADD COLUMN ${column}`);
    }
  }

  /** Adds what one agent used to its run, and keeps the latest reading of each limit. */
  recordUsage(id: number, usage: AgentUsage, now: Date): void {
    const week = usage.limits.find((l) => l.name === "seven_day") ?? usage.limits.find(isWeekly);
    this.db
      .prepare(
        `UPDATE runs SET week_used = coalesce(?, week_used),
           cost_usd = CASE WHEN ? IS NULL THEN cost_usd ELSE coalesce(cost_usd, 0) + ? END
         WHERE id = ?`,
      )
      .run(week?.used ?? null, usage.costUsd, usage.costUsd, id);
    const save = this.db.prepare(
      `INSERT INTO limits (name, used, exhausted, resets_at, read_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (name) DO UPDATE SET used = excluded.used, exhausted = excluded.exhausted,
         resets_at = excluded.resets_at, read_at = excluded.read_at`,
    );
    for (const l of usage.limits) {
      save.run(l.name, l.used, l.exhausted ? 1 : 0, l.resetsAt, now.toISOString());
    }
  }

  /** The latest reading of each usage limit that hasn't reset since. */
  limits(now: Date): LimitReading[] {
    return (
      this.db
        .prepare("SELECT * FROM limits WHERE resets_at > ? ORDER BY resets_at DESC, name")
        .all(now.toISOString()) as unknown as {
        name: string;
        used: number;
        exhausted: number;
        resets_at: string;
        read_at: string;
      }[]
    ).map((r) => ({
      name: r.name,
      used: r.used,
      exhausted: r.exhausted === 1,
      resetsAt: r.resets_at,
      readAt: r.read_at,
    }));
  }

  /** When Ash first watched a project: now, the first time this is asked. */
  watchedSince(project: string, now: Date): string {
    this.db
      .prepare("INSERT INTO watched (project, since) VALUES (?, ?) ON CONFLICT DO NOTHING")
      .run(project, now.toISOString());
    const row = this.db.prepare("SELECT since FROM watched WHERE project = ?").get(project);
    return (row as unknown as { since: string }).since;
  }

  /**
   * Whether something has been run, or is about to be. A run Ash was stopped in
   * the middle of doesn't count, unless that keeps happening.
   */
  hasRun(ticket: string): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM runs WHERE ticket = ?1 AND (outcome IS NULL OR outcome != 'abandoned'
             OR (SELECT count(*) FROM runs WHERE ticket = ?1) >= ?2)`,
        )
        .get(ticket, MAX_CUT_OFFS) !== undefined
    );
  }

  /** Claims a ticket. Returns the run id, or undefined if it is already queued or running. */
  claim(ticket: string, now: Date, about?: { title: string; url: string }): number | undefined {
    const r = this.db
      .prepare(
        `INSERT INTO runs (ticket, state, queued_at, title, url) VALUES (?, 'queued', ?, ?, ?)
         ON CONFLICT DO NOTHING RETURNING id`,
      )
      .get(ticket, now.toISOString(), about?.title ?? null, about?.url ?? null) as
      { id: number } | undefined;
    return r?.id;
  }

  /**
   * Starts the oldest queued runs while fewer than `cap` are running, in one
   * transaction so two callers can never go over the cap. Returns the started runs.
   */
  startUpTo(cap: number, now: Date): LedgerRow[] {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const running = (
        this.db.prepare("SELECT count(*) AS n FROM runs WHERE state = 'running'").get() as {
          n: number;
        }
      ).n;
      const free = Math.max(0, cap - running);
      const rows = this.db
        .prepare("SELECT * FROM runs WHERE state = 'queued' ORDER BY id LIMIT ?")
        .all(free) as unknown as Row[];
      const start = this.db.prepare(
        "UPDATE runs SET state = 'running', started_at = ? WHERE id = ?",
      );
      for (const r of rows) start.run(now.toISOString(), r.id);
      this.db.exec("COMMIT");
      return rows.map((r) => toLedger({ ...r, state: "running", started_at: now.toISOString() }));
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  finish(
    id: number,
    now: Date,
    result: {
      phase?: string | null;
      outcome: string;
      pullRequest?: string | null;
      error?: string | null;
      folder?: string | null;
    },
  ): void {
    this.db
      .prepare(
        `UPDATE runs SET state = 'done', ended_at = ?, phase = ?, outcome = ?,
           pull_request = ?, error = ?, folder = ? WHERE id = ?`,
      )
      .run(
        now.toISOString(),
        result.phase ?? null,
        result.outcome,
        result.pullRequest ?? null,
        result.error ?? null,
        result.folder ?? null,
        id,
      );
  }

  /** Drops a queued run that should no longer start, such as a ticket that lost ash:go. */
  cancel(id: number, now: Date, reason: string): void {
    this.db
      .prepare(
        "UPDATE runs SET state = 'done', ended_at = ?, outcome = 'cancelled', error = ? WHERE id = ? AND state = 'queued'",
      )
      .run(now.toISOString(), reason, id);
  }

  /**
   * After a restart, runs that were running belonged to a process that is gone.
   * Marks tickets' runs `cut-off`, for Ash to carry on with, and learning from a
   * pull request `abandoned`, because that starts again. Returns their keys, so
   * that what they left on this machine can be removed.
   */
  cutOffRunning(now: Date): string[] {
    const rows = this.db
      .prepare("SELECT ticket FROM runs WHERE state = 'running'")
      .all() as unknown as { ticket: string }[];
    this.db
      .prepare(
        `UPDATE runs SET state = 'done', ended_at = ?, error = 'Ash stopped while this was running',
           outcome = CASE WHEN ticket GLOB '*#*' THEN 'cut-off' ELSE 'abandoned' END
         WHERE state = 'running'`,
      )
      .run(now.toISOString());
    return rows.map((r) => r.ticket);
  }

  /** Each run that was interrupted or cut off and hasn't been picked up again since: it is its ticket's latest. */
  interrupted(): LedgerRow[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM runs WHERE id IN (SELECT max(id) FROM runs GROUP BY ticket)
             AND outcome IN ('interrupted', 'cut-off') ORDER BY id`,
        )
        .all() as unknown as Row[]
    ).map(toLedger);
  }

  /** How many of a ticket's latest runs in a row were cut short, up to now, and by what. */
  setbacks(ticket: string): Setbacks {
    const row = this.db
      .prepare(
        `SELECT count(*) AS n, coalesce(sum(outcome = 'cut-off'), 0) AS cut FROM runs
           WHERE ticket = ?1 AND state = 'done' AND id >
             (SELECT coalesce(max(id), 0) FROM runs WHERE ticket = ?1 AND state = 'done'
                AND outcome NOT IN ('interrupted', 'cut-off'))`,
      )
      .get(ticket) as unknown as { n: number; cut: number };
    return { all: row.n, interrupted: row.n - row.cut, cutOff: row.cut };
  }

  /** Counts a run that was cut off as failed, so that Ash doesn't carry on with it. */
  giveUp(id: number, error: string): void {
    this.db.prepare("UPDATE runs SET outcome = 'failed', error = ? WHERE id = ?").run(error, id);
  }

  /** Notes that a run was given a pull request's failed CI to fix, at a commit. */
  addCiAttempt(a: CiAttempt, run: number): void {
    this.db
      .prepare("INSERT OR IGNORE INTO ci_attempts (ticket, pull, sha, run) VALUES (?, ?, ?, ?)")
      .run(a.ticket, a.pull, a.sha, run);
  }

  /** Whether a run has tried to fix CI at this very commit. One that Ash was stopped in doesn't count. */
  triedCi(a: CiAttempt): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM ci_attempts a JOIN runs r ON r.id = a.run
             WHERE a.ticket = ? AND a.pull = ? AND a.sha = ?
               AND coalesce(r.outcome, '') NOT IN ('abandoned', 'cancelled')`,
        )
        .get(a.ticket, a.pull, a.sha) !== undefined
    );
  }

  /** How many runs have tried to fix a pull request's CI, since a person last released its ticket. One that was cut short counts once it is carried on. */
  ciAttempts(a: Pick<CiAttempt, "ticket" | "pull">): number {
    const row = this.db
      .prepare(
        `SELECT count(*) AS n FROM ci_attempts a JOIN runs r ON r.id = a.run
           WHERE a.ticket = ? AND a.pull = ? AND coalesce(r.outcome, '') NOT IN ('cancelled', 'interrupted', 'cut-off')`,
      )
      .get(a.ticket, a.pull) as unknown as { n: number };
    return row.n;
  }

  /** A person has had their say on a ticket, so Ash may try its CI again. */
  forgetCiAttempts(ticket: string): void {
    this.db.prepare("DELETE FROM ci_attempts WHERE ticket = ?").run(ticket);
  }

  active(): LedgerRow[] {
    return (
      this.db
        .prepare("SELECT * FROM runs WHERE state IN ('queued', 'running') ORDER BY id")
        .all() as unknown as Row[]
    ).map(toLedger);
  }

  ledger(limit = 50): LedgerRow[] {
    return (
      this.db.prepare("SELECT * FROM runs ORDER BY id DESC LIMIT ?").all(limit) as unknown as Row[]
    )
      .map(toLedger)
      .reverse();
  }

  /** The runs that finished last, latest first. */
  finished(limit: number): LedgerRow[] {
    return (
      this.db
        .prepare("SELECT * FROM runs WHERE state = 'done' ORDER BY ended_at DESC, id DESC LIMIT ?")
        .all(limit) as unknown as Row[]
    ).map(toLedger);
  }

  close(): void {
    this.db.close();
  }
}
