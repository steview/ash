/**
 * The pure parts of the workflow: which phase a ticket is in, what people
 * said since Ash last spoke, and how Ash reads what its agents wrote.
 */
import { LABELS } from "../hosts/labels.js";
import type { Comment, Issue } from "../hosts/types.js";

/** Hidden markers at the start of Ash's own comments, so it can find them again. */
export const MARKERS = {
  plan: "<!-- ash:plan -->",
  /** Ash stopped while planning. */
  planStop: "<!-- ash:plan-stop -->",
  /** Ash stopped while building. */
  stop: "<!-- ash:stop -->",
  note: "<!-- ash:note -->",
  /** Ash's answer on a pull request, after acting on what people said there. */
  prReply: "<!-- ash:pr-reply -->",
} as const;

const ASH_MARKER = /^\s*<!-- ash:[a-z-]+ -->/;

/** A note says only what happened, such as that a run failed: Ash hasn't dealt with anything. */
const isNote = (c: Comment): boolean => (c.body ?? "").trimStart().startsWith(MARKERS.note);

export const isAshComment = (c: Comment): boolean => ASH_MARKER.test(c.body ?? "");

/**
 * The comment of Ash's own that starts with the same marker as `body`, if it was
 * made since a time, give or take the clocks' difference. Trackers can give a
 * comment back in other words than it was written in, so the text isn't compared.
 */
export function saidSince(
  comments: readonly Comment[],
  body: string,
  since: number,
): Comment | undefined {
  const marker = ASH_MARKER.exec(body)?.[0].trim();
  return comments.findLast(
    (c) =>
      marker !== undefined &&
      (c.body ?? "").trimStart().startsWith(marker) &&
      Date.parse(c.created_at) > since - 60_000,
  );
}

export type Phase =
  | { kind: "plan" }
  | { kind: "build"; plan: Comment | undefined }
  /** Act on the open pull request: people's comments since Ash's last reply, a merge conflict or failed CI. */
  | { kind: "respond"; plan: Comment | undefined }
  | { kind: "wait"; reason: string }
  | { kind: "refuse"; reason: string };

export interface PhaseInput {
  issue: Pick<Issue, "state" | "labels" | "pull_request">;
  comments: readonly Comment[];
  /** The project wants plans reviewed before building. */
  planReview: boolean;
  /** The person running Ash by hand asked to skip the plan. */
  skipPlan?: boolean;
  /** The ticket's open pull request has merge conflicts. */
  conflicted?: boolean;
  /** The project's own CI failed on it. */
  ciFailed?: boolean;
}

const has = (issue: PhaseInput["issue"], label: string): boolean =>
  issue.labels.some((l) => l.name === label);

/** The newest comment of Ash's that starts with this marker. */
export function latest(comments: readonly Comment[], marker: string): Comment | undefined {
  return [...comments].reverse().find((c) => (c.body ?? "").trimStart().startsWith(marker));
}

/**
 * Works out what Ash should do next with a ticket, from its labels and comments.
 * A person moves a ticket on by adding `ash:go`.
 */
export function decidePhase(input: PhaseInput): Phase {
  const { issue, comments } = input;
  if (issue.pull_request) return { kind: "refuse", reason: "it is a pull request" };
  if (issue.state !== "open") return { kind: "refuse", reason: "it is closed" };
  const go = has(issue, LABELS.go);
  if (has(issue, LABELS.needsHuman) && !go) {
    return {
      kind: "wait",
      reason: `Ash stopped and is waiting for a person: answer on the ticket, then add ${LABELS.go}`,
    };
  }
  const plan = latest(comments, MARKERS.plan);
  if (has(issue, LABELS.review)) {
    if (go || input.conflicted || input.ciFailed) return { kind: "respond", plan };
    return {
      kind: "wait",
      reason: `a pull request is open: comment on it, then add ${LABELS.go} for Ash to act on the comments`,
    };
  }
  const needsPlan = input.planReview && !input.skipPlan && !has(issue, LABELS.noPlan);
  if (!needsPlan) return { kind: "build", plan };
  if (!plan) return { kind: "plan" };
  const planStop = latest(comments, MARKERS.planStop);
  // Planning stopped after the last plan, and a person answered: plan again with the answer.
  if (planStop && planStop.created_at > plan.created_at && go) return { kind: "plan" };
  if (!go) {
    return {
      kind: "wait",
      reason: `the plan is waiting for review: add ${LABELS.go} to approve it`,
    };
  }
  return { kind: "build", plan };
}

/** What people said on a pull request since a time, as text for the builder. */
export function renderPullFeedback(
  conversation: {
    comments: readonly Comment[];
    reviews: readonly {
      body: string | null;
      state: string;
      submitted_at?: string | null;
      user: { login: string } | null;
    }[];
    lineComments: readonly {
      body: string;
      path: string;
      line?: number | null;
      original_line?: number | null;
      created_at: string;
      user: { login: string } | null;
    }[];
  },
  since: string,
): string {
  const who = (u: { login: string } | null): string => u?.login ?? "someone";
  const items: { at: string; text: string }[] = [];
  for (const c of conversation.comments) {
    if (c.created_at <= since || isAshComment(c) || !(c.body ?? "").trim()) continue;
    items.push({
      at: c.created_at,
      text: `### ${who(c.user)} commented\n\n${(c.body ?? "").trim()}`,
    });
  }
  for (const r of conversation.reviews) {
    const at = r.submitted_at ?? "";
    if (at <= since || !(r.body ?? "").trim()) continue;
    const verb = r.state === "CHANGES_REQUESTED" ? "asked for changes" : "reviewed";
    items.push({ at, text: `### ${who(r.user)} ${verb}\n\n${(r.body ?? "").trim()}` });
  }
  for (const c of conversation.lineComments) {
    if (c.created_at <= since || !c.body.trim()) continue;
    const line = c.line ?? c.original_line;
    const where = line ? `${c.path}:${String(line)}` : c.path;
    items.push({
      at: c.created_at,
      text: `### ${who(c.user)} on \`${where}\`\n\n${c.body.trim()}`,
    });
  }
  return items
    .sort((a, b) => a.at.localeCompare(b.at))
    .map((i) => i.text)
    .join("\n\n");
}

/** What people wrote since Ash's last comment that wasn't just a note, oldest first. */
export function feedbackSince(comments: readonly Comment[]): Comment[] {
  let last = -1;
  comments.forEach((c, i) => {
    if (isAshComment(c) && !isNote(c)) last = i;
  });
  return comments.slice(last + 1).filter((c) => (c.body ?? "").trim() && !isNote(c));
}

/**
 * When Ash's last word on the ticket was a stop, the question and what people
 * answered after it, as text for the builder; otherwise "".
 */
export function ticketAnswers(comments: readonly Comment[]): string {
  const answers = feedbackSince(comments);
  if (!answers.length) return "";
  const asked = [...comments].reverse().find((c) => isAshComment(c) && !isNote(c));
  if (!asked || !(asked.body ?? "").trimStart().startsWith(MARKERS.stop)) return "";
  const question = (asked.body ?? "").trimStart().slice(MARKERS.stop.length).trim();
  return `## What Ash asked (${asked.created_at})\n\n${question}\n\n## What people answered\n\n${renderFeedback(answers)}`;
}

export function renderFeedback(comments: readonly Comment[]): string {
  if (!comments.length) return "";
  return comments
    .map(
      (c) =>
        `### ${c.user?.login ?? "someone"} wrote (${c.created_at})\n\n${(c.body ?? "").trim()}`,
    )
    .join("\n\n");
}

/** The kinds of stop an agent can ask for, plus Ash's own when the gate isn't met or CI still fails. */
export const STOP_KINDS = ["Decision", "Information", "Access", "Gate", "CI"] as const;
export type StopKind = (typeof STOP_KINDS)[number];

export interface Stop {
  kind: StopKind;
  text: string;
}

/**
 * Reads `/ash/out/stop.md`. Its first line starts with the kind, such as
 * "Decision: which table should own this?". Anything else counts as Information.
 */
export function parseStop(text: string): Stop | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const match = /^\**\s*(Decision|Information|Access|Gate)\s*\**\s*:\s*\**\s*/i.exec(trimmed);
  if (!match?.[1]) return { kind: "Information", text: trimmed };
  const word = match[1].toLowerCase();
  const kind = STOP_KINDS.find((k) => k.toLowerCase() === word) ?? "Information";
  return { kind, text: trimmed.slice(match[0].length).trim() };
}

const STOP_HEADINGS: Record<StopKind, string> = {
  Decision: "Ash needs a decision",
  Information: "Ash needs more information",
  Access: "Ash needs access it doesn't have",
  Gate: "Ash couldn't get this through its quality gate",
  CI: "The project's CI still fails",
};

export function stopComment(stop: Stop, phase: "plan" | "build"): string {
  return [
    phase === "plan" ? MARKERS.planStop : MARKERS.stop,
    `### ${STOP_HEADINGS[stop.kind]}`,
    "",
    stop.text,
    "",
    stop.kind === "Gate"
      ? `_To start again from scratch, close the pull request, remove \`${LABELS.review}\` and add \`${LABELS.go}\` here._`
      : `_Reply here, then add the \`${LABELS.go}\` label and Ash will carry on._`,
  ].join("\n");
}

/** What a ticket is told when Ash keeps being cut off in the middle of it. */
export function cutOffComment(times: number): string {
  return [
    MARKERS.note,
    `### Ash was cut off ${String(times)} times in a row while working on this`,
    "",
    "Each time, Ash or the machine it runs on stopped in the middle of this ticket, so Ash won't start it again by itself. It may be chance. It may also be this work, for example if it uses up the machine's memory. The logs of `ash serve` and of the run can help to tell.",
    "",
    `_Ash kept the steps it finished: add \`${LABELS.go}\` to carry on from there. To start again instead, comment here first with what to do differently._`,
  ].join("\n");
}

export function planComment(plan: string, model: string | undefined): string {
  return [
    MARKERS.plan,
    plan.trim(),
    "",
    "---",
    `_Plan by Ash${model ? ` (${model})` : ""}. To approve it, add the \`${LABELS.go}\` label. ` +
      `To change it, reply with what to change, then add \`${LABELS.go}\`: Ash builds with your reply in mind._`,
  ].join("\n");
}

/**
 * A plan must open with a short digest for people, then the full detail for
 * the agent. Returns what is wrong, or an empty list.
 */
export function planProblems(plan: string): string[] {
  const problems: string[] = [];
  const digest = /^##\s+Digest\b/im.exec(plan);
  const detail = /^##\s+Detail\b/im.exec(plan);
  if (!digest) problems.push('it has no "## Digest" section');
  if (!detail) problems.push('it has no "## Detail" section');
  if (digest && detail && digest.index > detail.index) {
    problems.push("the digest must come before the detail");
  }
  return problems;
}

export type Verdict = "approve" | "changes";

export interface Review {
  role: string;
  verdict: Verdict;
  text: string;
  /** Whether the review has an Evidence section that points at code. Unset is treated as yes. */
  evidence?: boolean;
  /** Whether the review goes through the project's rules. Unset when it has none. */
  rulesChecked?: boolean;
}

/**
 * Whether a review backs itself up: an `Evidence` heading followed by at
 * least one reference to a file and line, such as `src/parse.ts:42`.
 */
export function hasEvidence(text: string): boolean {
  return /[\w-]*[./][\w./-]*:\d+/.test(section(text, "evidence"));
}

/** The text under a heading in a review, up to the next one, or "". */
function section(text: string, heading: string): string {
  const lines = text.split("\n");
  const start = lines.findIndex((l) =>
    new RegExp(`^\\s*(#{1,6}\\s*|\\*\\*)${heading}\\b`, "i").test(l),
  );
  if (start < 0) return "";
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^\s*#{1,2}\s/.test(l));
  return (end < 0 ? rest : rest.slice(0, end)).join("\n").trim();
}

/**
 * Reads a reviewer's file. Its first line is `VERDICT: approve` or
 * `VERDICT: changes`. When the project has rules, it also needs a `Rules` section.
 */
export function parseReview(role: string, text: string, hasRules = false): Review {
  const trimmed = text.trim();
  const match = /^\**\s*VERDICT\s*\**\s*:\s*\**\s*(approve|changes)\b/i.exec(trimmed);
  if (!match?.[1]) {
    return {
      role,
      verdict: "changes",
      text: trimmed
        ? `The reviewer didn't give a verdict, so Ash counts it as asking for changes.\n\n${trimmed}`
        : "The reviewer wrote nothing, so Ash counts it as asking for changes.",
    };
  }
  const verdict = match[1].toLowerCase() === "approve" ? "approve" : "changes";
  const rest = trimmed.includes("\n") ? trimmed.slice(trimmed.indexOf("\n") + 1).trim() : "";
  return {
    role,
    verdict,
    text: rest,
    evidence: hasEvidence(rest),
    ...(hasRules ? { rulesChecked: section(rest, "rules") !== "" } : {}),
  };
}
