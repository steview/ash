import { limitName, percent } from "../agents/usage.js";
import { clock } from "./guard.js";
import type { LedgerRow, LimitReading } from "./store.js";

/** How long something took, or has taken so far. */
export function duration(from: string | null, to: string | null, now: Date): string {
  if (!from) return "";
  const ms = (to ? new Date(to) : now).getTime() - new Date(from).getTime();
  const secs = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(secs / 60);
  return m ? `${String(m)}m ${String(secs % 60).padStart(2, "0")}s` : `${String(secs)}s`;
}

const time = (iso: string | null): string => (iso ? iso.slice(0, 16).replace("T", " ") : "");

/** The ledger as a plain-text table. */
export function renderLedger(rows: readonly LedgerRow[], now: Date): string {
  if (!rows.length) return "No runs yet.";
  const table = [
    [
      "Run",
      "Ticket",
      "Queued (UTC)",
      "Took",
      "Cost",
      "Week",
      "Phase",
      "Outcome",
      "Pull request / error",
    ],
    ...rows.map((r) => [
      String(r.id),
      r.ticket,
      time(r.queuedAt),
      r.state === "queued" ? "" : duration(r.startedAt, r.endedAt, now),
      r.costUsd === null ? "" : `$${r.costUsd.toFixed(2)}`,
      r.weekUsed === null ? "" : percent(r.weekUsed),
      r.phase ?? "",
      r.state === "done" ? (r.outcome ?? "") : r.state,
      r.pullRequest ?? (r.error ? (r.error.split("\n")[0]?.slice(0, 60) ?? "") : ""),
    ]),
  ];
  const widths =
    table[0]?.map((_, c) => Math.max(...table.map((row) => (row[c] ?? "").length))) ?? [];
  return table
    .map((row) =>
      row
        .map((cell, c) => cell.padEnd(widths[c] ?? 0))
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
}

/** What is left to say under the ledger: the usage limits, as last read, and what the columns mean. */
export function renderLimits(limits: readonly LimitReading[]): string {
  if (!limits.length) return "";
  return [
    ...limits.map(
      (l) =>
        `The ${limitName(l.name)} usage limit ${l.exhausted ? "is used up" : `was ${percent(l.used)} spent`} (read ${clock(new Date(l.readAt))}). It resets ${clock(new Date(l.resetsAt))}.`,
    ),
    "Cost is what a run would cost at API prices; a subscription isn't charged it. Week is how much of the weekly limit was spent, by everything on the subscription, when the run ended.",
  ].join("\n");
}
