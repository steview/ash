import { criticalPath, rounds, summarise, type Status, type Tree } from "./graph.js";

const SYMBOL: Record<Status, string> = {
  done: "✓",
  review: "◐",
  running: "▶",
  ready: "○",
  blocked: "⊘",
};

const LABEL: Record<Status, string> = {
  done: "done",
  review: "in review",
  running: "running",
  ready: "ready",
  blocked: "blocked",
};

/** One line saying how far along the epic is and how much can run at once. */
export function summaryLine(tree: Tree): string {
  const s = summarise(tree);
  const counts = (Object.keys(LABEL) as Status[])
    .filter((st) => s.byStatus[st] > 0)
    .map((st) => `${String(s.byStatus[st])} ${LABEL[st]}`)
    .join(", ");
  return (
    `${String(s.byStatus.done)} of ${String(s.total)} done (${counts}). ` +
    `Up to ${String(s.maxParallel)} agents can work at once across the epic, ` +
    `${String(s.maxParallelRemaining)} on what is left, which needs at least ` +
    `${String(s.roundsRemaining)} more ${s.roundsRemaining === 1 ? "round" : "rounds"}.`
  );
}

/** A plain-text tree for the terminal, grouped into rounds. */
export function renderText(tree: Tree): string {
  const lines = [`${tree.epic.title} (${tree.epic.key})`, summaryLine(tree), ""];
  rounds(tree).forEach((round, i) => {
    lines.push(`Round ${String(i + 1)}`);
    for (const t of round) {
      const after = t.blockedBy.length ? `  (after ${t.blockedBy.join(", ")})` : "";
      lines.push(`  ${SYMBOL[t.status]} ${t.key} ${t.title}${after}`);
    }
  });
  lines.push("", legend());
  return lines.join("\n");
}

function legend(): string {
  return (Object.keys(LABEL) as Status[]).map((s) => `${SYMBOL[s]} ${LABEL[s]}`).join("  ");
}

const STYLE: Record<Status, string> = {
  done: "fill:#d3f9d8,stroke:#2b8a3e,color:#1b4d26",
  review: "fill:#e5dbff,stroke:#6741d9,color:#2f1c6a",
  running: "fill:#d0ebff,stroke:#1c7ed6,color:#0b3d6b",
  ready: "fill:#ffffff,stroke:#495057,color:#212529",
  blocked: "fill:#f1f3f5,stroke:#adb5bd,color:#868e96,stroke-dasharray:4 3",
};

/** A Mermaid flowchart, which GitHub and GitLab draw from Markdown. */
export function renderMermaid(tree: Tree): string {
  const id = new Map(tree.tickets.map((t, i) => [t.key, `t${String(i + 1)}`]));
  const longest = new Set(criticalPath(tree).map((t) => t.key));
  const lines = ["flowchart TD"];
  for (const t of tree.tickets) {
    lines.push(`  ${idOf(id, t.key)}["${escapeLabel(`${t.key} ${t.title}`)}"]:::${t.status}`);
  }
  let edge = 0;
  const thick: number[] = [];
  for (const t of tree.tickets) {
    for (const b of t.blockedBy) {
      lines.push(`  ${idOf(id, b)} --> ${idOf(id, t.key)}`);
      if (longest.has(b) && longest.has(t.key)) thick.push(edge);
      edge += 1;
    }
  }
  for (const t of tree.tickets) {
    if (t.url) lines.push(`  click ${idOf(id, t.key)} "${t.url}"`);
  }
  for (const s of Object.keys(STYLE) as Status[]) lines.push(`  classDef ${s} ${STYLE[s]}`);
  if (thick.length) lines.push(`  linkStyle ${thick.join(",")} stroke-width:3px`);
  return lines.join("\n");
}

function idOf(ids: Map<string, string>, key: string): string {
  const v = ids.get(key);
  if (!v) throw new Error(`no id for ${key}`);
  return v;
}

function escapeLabel(text: string): string {
  return text.replaceAll('"', "#quot;").replaceAll("<", "#lt;").replaceAll(">", "#gt;");
}

export const SECTION_START = "<!-- ash:tree:start -->";
export const SECTION_END = "<!-- ash:tree:end -->";

/** The Markdown section Ash keeps up to date in an epic's description. */
export function renderEpicSection(tree: Tree, drawsMermaid = true): string {
  const intro = [
    SECTION_START,
    "## Dependency tree",
    "",
    "_Kept up to date by Ash. Edits between these markers are overwritten._",
    "",
  ];
  if (!drawsMermaid) return [...intro, "```", renderText(tree), "```", "", SECTION_END].join("\n");
  return [
    ...intro,
    summaryLine(tree),
    "",
    "```mermaid",
    renderMermaid(tree),
    "```",
    "",
    `Key: ${legend()}. Thick arrows mark the longest chain.`,
    SECTION_END,
  ].join("\n");
}

/** Puts the tree section into a description, replacing any earlier one. */
export function withEpicSection(body: string, section: string): string {
  const start = body.indexOf(SECTION_START);
  const end = body.indexOf(SECTION_END);
  if (start !== -1 && end > start) {
    return body.slice(0, start) + section + body.slice(end + SECTION_END.length);
  }
  return `${body.trimEnd()}\n\n${section}\n`;
}

/** A description as people wrote it, without the tree section. */
export function withoutEpicSection(body: string): string {
  const start = body.indexOf(SECTION_START);
  const end = body.indexOf(SECTION_END);
  return start !== -1 && end > start
    ? body.slice(0, start) + body.slice(end + SECTION_END.length)
    : body;
}
