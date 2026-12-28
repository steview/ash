/**
 * The pure parts of learning from people's reviews: which pull requests are
 * Ash's, what people said and pushed on them, and the project's rules file.
 */
import { isAshComment, latest, MARKERS, renderFeedback, renderPullFeedback } from "../run/phase.js";
import type { Comment, Conversation } from "../hosts/types.js";

/** The rules people's reviews have taught Ash, kept with the project so its owner decides them. */
export const RULES_PATH = ".ash/rules.md";
/** Where Ash proposes new rules: one branch, so there is never more than one open proposal. */
export const RULES_BRANCH = "ash/rules";

/** The ticket number in one of Ash's branches: `ash/12-title`, or `ash/team-12-title` for Linear. */
export function ticketOfBranch(ref: string): number | undefined {
  const m = /^ash\/(?:[a-z][a-z0-9_]*-)?(\d+)(?:-|$)/i.exec(ref);
  return m?.[1] ? Number(m[1]) : undefined;
}

/** A push Ash made to a pull request's branch: the commit it built on, and the one it left. */
export interface Push {
  from: string;
  to: string;
}

const PUSHES = /<!-- ash:pushes ([0-9a-f. ]*)-->/;

/** A hidden line for a pull request's description that says which commits are Ash's own. */
export const pushesMarker = (pushes: readonly Push[]): string =>
  `<!-- ash:pushes ${pushes.map((p) => `${p.from}..${p.to} `).join("")}-->`;

export function parsePushes(body: string | null): Push[] {
  const pushes: Push[] = [];
  for (const pair of (PUSHES.exec(body ?? "")?.[1] ?? "").split(" ")) {
    const m = /^([0-9a-f]{7,64})\.\.([0-9a-f]{7,64})$/.exec(pair);
    if (m?.[1] && m[2]) pushes.push({ from: m[1], to: m[2] });
  }
  return pushes;
}

/** The ranges people pushed themselves: whatever the branch gained between Ash's pushes, and after. */
export function peoplesRanges(pushes: readonly Push[], head: string): Push[] {
  return pushes
    .map((p, i) => ({ from: p.to, to: pushes[i + 1]?.from ?? head }))
    .filter((r) => r.from !== r.to);
}

/** Apps comment too (coverage, previews, dependency bots); only people teach Ash. */
const byPerson = (c: { user: { login: string } | null }): boolean =>
  !(c.user?.login ?? "").endsWith("[bot]");

/** Everything people said on a pull request, and on its ticket while it was open, or "". */
export function peopleSaid(
  conversation: Conversation,
  ticketComments: readonly Comment[],
  openedAt: string,
): string {
  const onPull = renderPullFeedback(
    {
      comments: conversation.comments.filter(byPerson),
      reviews: conversation.reviews.filter(byPerson),
      lineComments: conversation.lineComments.filter(byPerson),
    },
    "",
  );
  const onTicket = renderFeedback(
    ticketComments.filter(
      (c) =>
        c.created_at > openedAt && byPerson(c) && !isAshComment(c) && (c.body ?? "").trim() !== "",
    ),
  );
  if (!onPull && !onTicket) return "";
  const reply = latest(conversation.comments, MARKERS.prReply);
  return [
    ...(onPull ? [`## On the pull request\n\n${onPull}`] : []),
    ...(onTicket ? [`## On the ticket, while the pull request was open\n\n${onTicket}`] : []),
    ...(reply
      ? [
          `## Ash's last reply, for context\n\n${(reply.body ?? "").replace(MARKERS.prReply, "").trim()}`,
        ]
      : []),
  ].join("\n\n");
}

/** Each rule in a rules file: a top-level bullet, with any lines that carry it on, as one line. */
export function parseRules(text: string): string[] {
  const rules: string[] = [];
  let open = false;
  for (const line of text.split("\n")) {
    const bullet = /^[-*]\s+(.*\S)\s*$/.exec(line);
    if (bullet?.[1]) {
      rules.push(bullet[1]);
      open = true;
    } else if (open && /^\s+\S/.test(line)) {
      rules.push(`${rules.pop() ?? ""} ${line.trim()}`);
    } else {
      open = false;
    }
  }
  return rules;
}

export interface RulesChange {
  added: string[];
  removed: string[];
}

export function rulesChange(before: string, after: string): RulesChange {
  const old = parseRules(before);
  const now = parseRules(after);
  return {
    added: now.filter((r) => !old.includes(r)),
    removed: old.filter((r) => !now.includes(r)),
  };
}

const HEADING = `# Project rules

What people's reviews have taught Ash about this project. Its planner, builder and reviewers follow these rules. Edit them freely: this file is yours.
`;

/** The new rules file: what the agent wrote, with a link on each new rule to the review behind it. */
export function finishRules(before: string, written: string, source: string): string {
  const fresh = new Set(rulesChange(before, written).added);
  const lines = written.trim().split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (!/^[-*]\s+\S/.test(line)) {
      out.push(line);
      continue;
    }
    const whole = [line];
    while (/^\s+\S/.test(lines[i + 1] ?? "")) {
      i += 1;
      whole.push(lines[i] ?? "");
    }
    const [rule = ""] = parseRules(whole.join("\n"));
    if (fresh.has(rule) && !rule.includes(source)) {
      whole.push(`${(whole.pop() ?? "").trimEnd()} (${source})`);
    }
    out.push(...whole);
  }
  const text = `${out.join("\n")}\n`;
  return /^#\s/m.test(text) ? text : `${HEADING}\n${text}`;
}

const list = (rules: readonly string[]): string => rules.map((r) => `- ${r}`).join("\n");

/** The proposal's description: what accepting it changes, worked out from the file itself. */
export function rulesPullBody(change: RulesChange): string {
  return [
    "Ash proposes these rules from what people changed or turned down on its pull requests. Once this is merged, its planner, builder and reviewers follow them on every ticket.",
    "",
    ...(change.added.length ? ["### New rules", "", list(change.added), ""] : []),
    ...(change.removed.length
      ? ["### Rules this replaces or removes", "", list(change.removed), ""]
      : []),
    "---",
    "",
    `To change a rule, edit \`${RULES_PATH}\` on this branch before merging. To turn them all down, close this pull request. Until then, Ash adds what it learns next to it. To stop Ash proposing rules, set \`learn: false\` in \`.ash/config.yml\`.`,
  ].join("\n");
}
