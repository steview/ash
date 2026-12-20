/**
 * The pure parts of the workflow: which phase a ticket is in, what people
 * said since Ash last spoke, and how Ash reads what its agents wrote.
 */
import type { Comment, Issue } from "../github/issues.js";
import { LABELS } from "../github/issues.js";

/** Hidden markers at the start of Ash's own comments, so it can find them again. */
export const MARKERS = {
  plan: "<!-- ash:plan -->",
  /** Ash stopped while planning. */
  planStop: "<!-- ash:plan-stop -->",
  /** Ash stopped while building. */
  stop: "<!-- ash:stop -->",
  note: "<!-- ash:note -->",
} as const;

const ASH_MARKER = /^\s*<!-- ash:[a-z-]+ -->/;

export const isAshComment = (c: Comment): boolean => ASH_MARKER.test(c.body ?? "");

export type Phase =
  | { kind: "plan" }
  | { kind: "build"; plan: Comment | undefined }
  | { kind: "wait"; reason: string }
  | { kind: "refuse"; reason: string };

export interface PhaseInput {
  issue: Pick<Issue, "state" | "labels" | "pull_request">;
  comments: readonly Comment[];
  /** The project wants plans reviewed before building. */
  planReview: boolean;
  /** The person running Ash by hand asked to skip the plan. */
  skipPlan?: boolean;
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
  if (has(issue, LABELS.review)) {
    return { kind: "refuse", reason: `it is labelled ${LABELS.review}: a pull request is open` };
  }
  const go = has(issue, LABELS.go);
  if (has(issue, LABELS.needsHuman) && !go) {
    return {
      kind: "wait",
      reason: `Ash stopped and is waiting for a person: answer on the ticket, then add ${LABELS.go}`,
    };
  }
  const plan = latest(comments, MARKERS.plan);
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

/** What people wrote since Ash's last comment, oldest first. */
export function feedbackSince(comments: readonly Comment[]): Comment[] {
  let last = -1;
  comments.forEach((c, i) => {
    if (isAshComment(c)) last = i;
  });
  return comments.slice(last + 1).filter((c) => (c.body ?? "").trim());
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

/** The kinds of stop an agent can ask for, plus Ash's own when the gate isn't met. */
export const STOP_KINDS = ["Decision", "Information", "Access", "Gate"] as const;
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
}

/**
 * Whether a review backs itself up: an `Evidence` heading followed by at
 * least one reference to a file and line, such as `src/parse.ts:42`.
 */
export function hasEvidence(text: string): boolean {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => /^\s*(#{1,6}\s*|\*\*)evidence\b/i.test(l));
  if (start < 0) return false;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^\s*#{1,2}\s/.test(l));
  const section = (end < 0 ? rest : rest.slice(0, end)).join("\n");
  return /[\w-]*[./][\w./-]*:\d+/.test(section);
}

/** Reads a reviewer's file. Its first line is `VERDICT: approve` or `VERDICT: changes`. */
export function parseReview(role: string, text: string): Review {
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
  return { role, verdict, text: rest, evidence: hasEvidence(rest) };
}
