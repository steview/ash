import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { claudeUsage } from "../src/agents/claude-stream.js";
import type { UsageLimit } from "../src/agents/usage.js";
import { parsePauseAt, pauseFor } from "../src/daemon/guard.js";
import { renderLedger, renderLimits } from "../src/daemon/ledger.js";
import { Store } from "../src/daemon/store.js";

const now = new Date("2026-12-24T09:00:00Z");
const monday = "2026-12-28T12:00:00.000Z";
const soon = "2026-12-24T11:00:00.000Z";
const secs = (iso: string): number => new Date(iso).getTime() / 1000;
const limit = (over: Partial<UsageLimit> = {}): UsageLimit => ({
  name: "seven_day",
  used: 0.5,
  exhausted: false,
  resetsAt: monday,
  ...over,
});

describe("reading Claude Code's usage", () => {
  const windows = (week: number, status = "allowed") => ({
    five_hour: { utilization: 0.1, resetsAt: secs(soon), status: "allowed" },
    seven_day: { utilization: week, resetsAt: secs(monday), status },
  });
  const read = (...events: object[]) =>
    claudeUsage(events.map((e) => JSON.stringify(e)).join("\n"));
  const limits = (info: object) =>
    read({ type: "rate_limit_event", rate_limit_info: info })?.limits;

  it("takes the last reading of every window, though the event is about only one", () => {
    const event = (week: number) => ({
      type: "rate_limit_event",
      rate_limit_info: {
        status: "allowed",
        rateLimitType: "five_hour",
        resetsAt: secs(soon),
        unifiedWindows: windows(week),
      },
    });
    expect(read(event(0.42), event(0.43))?.limits).toEqual([
      limit({ name: "five_hour", used: 0.1, resetsAt: soon }),
      limit({ used: 0.43 }),
    ]);
  });

  it("marks a limit that is refusing requests as exhausted", () => {
    const found = limits({
      status: "rejected",
      rateLimitType: "seven_day",
      resetsAt: secs(soon),
      unifiedWindows: windows(1, "rejected"),
    });
    expect(found).toContainEqual(limit({ used: 1, exhausted: true }));
  });

  it("reads one model's own weekly limit, which the windows leave out", () => {
    const info = { rateLimitType: "seven_day_opus", resetsAt: secs(monday) };
    expect(limits({ ...info, status: "rejected", unifiedWindows: windows(0.2) })).toContainEqual(
      limit({ name: "seven_day_opus", used: 1, exhausted: true }),
    );
    expect(limits({ ...info, status: "allowed_warning", utilization: 0.8 })).toEqual([
      limit({ name: "seven_day_opus", used: 0.8 }),
    ]);
  });

  it("ignores the limit on paid extra usage, and readings it can't place", () => {
    const info = { status: "rejected", rateLimitType: "overage", resetsAt: secs(monday) };
    expect(limits(info)).toBeUndefined();
    expect(limits({ status: "allowed", rateLimitType: "five_hour" })).toBeUndefined();
  });

  it("costs only this call, not the session's earlier ones", () => {
    const result = (costUSD: number) => ({
      type: "result",
      total_cost_usd: 9,
      model_usage_since_last_result: { a: { costUSD }, b: { costUSD: 1 } },
    });
    expect(read(result(0.5), result(0.25))?.costUsd).toBe(2.75);
    expect(read({ type: "result", total_cost_usd: 9 })).toBeUndefined();
  });
});

describe("deciding to pause", () => {
  it("pauses at the threshold until the weekly limit resets", () => {
    expect(pauseFor([limit({ used: 0.89 })], 0.9, now)).toBeUndefined();
    expect(pauseFor([limit({ used: 0.9 })], 0.9, now)).toEqual({
      until: new Date(monday),
      why: "90% of the weekly usage limit is spent",
    });
    expect(pauseFor([limit({ used: 0.95 })], 0.9, new Date(monday))).toBeUndefined();
  });

  it("pauses on the 5-hour limit only once it is used up", () => {
    const five = { name: "five_hour", resetsAt: soon };
    expect(pauseFor([limit({ ...five, used: 0.97 })], 0.9, now)).toBeUndefined();
    expect(pauseFor([limit({ ...five, used: 1, exhausted: true })], 0.9, now)).toEqual({
      until: new Date(soon),
      why: "the 5-hour usage limit is used up",
    });
  });

  it("waits for the last of several limits", () => {
    const both = [limit({ name: "five_hour", used: 1, resetsAt: soon }), limit({ used: 0.92 })];
    expect(pauseFor(both, 0.9, now)?.until).toEqual(new Date(monday));
  });

  it("reads --pause-at", () => {
    expect(parsePauseAt("85")).toBe(0.85);
    expect(parsePauseAt("85%")).toBe(0.85);
    expect(parsePauseAt("off")).toBeUndefined();
    for (const bad of ["0", "101", "", "soon"]) expect(() => parsePauseAt(bad)).toThrow("1 to 100");
  });
});

describe("usage in the ledger", () => {
  it("adds up a run's agents and keeps the latest reading until it resets", () => {
    const s = new Store(":memory:");
    const id = s.claim("o/r#1", now) ?? 0;
    s.recordUsage(id, { costUsd: 1.5, limits: [limit({ used: 0.41 })] }, now);
    s.recordUsage(id, { costUsd: 0.75, limits: [limit({ used: 0.43 })] }, now);
    s.recordUsage(id, { costUsd: null, limits: [] }, now);
    s.finish(id, now, { outcome: "failed", error: "x" });
    expect(s.ledger()[0]).toMatchObject({ costUsd: 2.25, weekUsed: 0.43, outcome: "failed" });
    expect(renderLedger(s.ledger(), now)).toMatch(/\$2\.25 +43% +failed/);
    expect(s.limits(now)).toEqual([{ ...limit({ used: 0.43 }), readAt: now.toISOString() }]);
    expect(renderLimits(s.limits(now))).toContain("weekly usage limit was 43% spent");
    expect(s.limits(new Date(monday))).toEqual([]);
    expect(renderLimits([])).toBe("");
  });

  it("opens a ledger made before usage was recorded", () => {
    const dir = mkdtempSync(join(tmpdir(), "ash-"));
    const path = join(dir, "ash.db");
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE runs (id INTEGER PRIMARY KEY, ticket TEXT NOT NULL, state TEXT NOT NULL,
      queued_at TEXT NOT NULL, started_at TEXT, ended_at TEXT, phase TEXT, outcome TEXT,
      pull_request TEXT, error TEXT, folder TEXT);
      INSERT INTO runs (ticket, state, queued_at) VALUES ('o/r#1', 'done', '2026-12-19T10:00:00Z')`);
    old.close();
    for (let i = 0; i < 2; i += 1) {
      const s = new Store(path);
      expect(s.ledger()[0]).toMatchObject({ ticket: "o/r#1", costUsd: null, weekUsed: null });
      s.close();
    }
    rmSync(dir, { recursive: true });
  });
});
