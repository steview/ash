import type { LedgerRow } from "./store.js";

function duration(from: string | null, to: string | null, now: Date): string {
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
    ["Run", "Ticket", "Queued (UTC)", "Took", "Phase", "Outcome", "Pull request / error"],
    ...rows.map((r) => [
      String(r.id),
      r.ticket,
      time(r.queuedAt),
      r.state === "queued" ? "" : duration(r.startedAt, r.endedAt, now),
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
