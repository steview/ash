/** Labels Ash puts on tickets, and the two a person uses. */
export const LABELS = {
  epic: "ash:epic",
  go: "ash:go",
  noPlan: "ash:no-plan",
  planning: "ash:planning",
  planReview: "ash:plan-review",
  running: "ash:working",
  needsHuman: "ash:needs-human",
  review: "ash:pr-open",
  /** Queued, but held back until a usage limit resets. */
  paused: "ash:paused",
  /** On a pull request: Ash couldn't run the check meaningfully, so nothing is verified. */
  unverified: "ash:unverified",
  sandbox: "ash:sandbox",
} as const;

export const LABEL_DEFINITIONS: readonly { name: string; color: string; description: string }[] = [
  {
    name: LABELS.go,
    color: "0e8a16",
    description: "Start, approve the plan, carry on after an answer, or act on PR comments",
  },
  { name: LABELS.noPlan, color: "c2e0c6", description: "Small, fully specified: skip plan review" },
  {
    name: LABELS.planning,
    color: "fbca04",
    description: "Ash is investigating and drafting a plan",
  },
  {
    name: LABELS.planReview,
    color: "d93f0b",
    description: "Ash posted a plan and is waiting for a person",
  },
  { name: LABELS.running, color: "1d76db", description: "Ash is working on this" },
  { name: LABELS.needsHuman, color: "b60205", description: "Ash stopped and needs a person" },
  { name: LABELS.review, color: "8a63d2", description: "Ash has opened a pull request for this" },
  {
    name: LABELS.paused,
    color: "c5def5",
    description: "Queued: Ash starts this when its usage limit resets",
  },
  {
    name: LABELS.unverified,
    color: "fbca04",
    description: "Ash couldn't run the check, so this pull request is unverified",
  },
  {
    name: LABELS.epic,
    color: "5319e7",
    description: "An epic: work is done through its sub-issues",
  },
  { name: LABELS.sandbox, color: "bfbfbf", description: "Created by an Ash sandbox reset" },
];
