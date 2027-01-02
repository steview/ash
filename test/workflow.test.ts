import { describe, expect, it } from "vitest";
import { claudeModelUsed, formatClaudeLine } from "../src/agents/claude-stream.js";
import { claudeCode } from "../src/agents/claude-code.js";
import { scriptAgent } from "../src/agents/script.js";
import type { Comment } from "../src/github/issues.js";
import { agentSettings, parseConfig } from "../src/project/config.js";
import {
  MARKERS,
  decidePhase,
  feedbackSince,
  hasEvidence,
  parseReview,
  renderPullFeedback,
  parseStop,
  planComment,
  planProblems,
  stopComment,
  ticketAnswers,
} from "../src/run/phase.js";
import { findings, planText } from "../src/run/run.js";
import { exec } from "../src/util/exec.js";

let at = 0;
const comment = (body: string, login = "steview"): Comment => {
  at += 1;
  return {
    id: at,
    body,
    created_at: `2026-12-19T10:00:${String(at).padStart(2, "0")}Z`,
    html_url: `https://example.test/c/${String(at)}`,
    user: { login },
  };
};
const issue = (...labels: string[]) => ({
  state: "open" as const,
  labels: labels.map((name) => ({ name })),
});
const plan = (): Comment => comment(planComment("## Digest\nx\n\n## Detail\ny", "opus"), "bot");

describe("deciding the phase", () => {
  it("plans a new ticket", () => {
    expect(decidePhase({ issue: issue(), comments: [], planReview: true }).kind).toBe("plan");
  });

  it("waits for approval once a plan is posted", () => {
    const p = decidePhase({
      issue: issue("ash:plan-review"),
      comments: [plan()],
      planReview: true,
    });
    expect(p).toMatchObject({ kind: "wait" });
  });

  it("builds from the plan once a person adds ash:go", () => {
    const posted = plan();
    const p = decidePhase({ issue: issue("ash:go"), comments: [posted], planReview: true });
    expect(p).toEqual({ kind: "build", plan: posted });
  });

  it("builds straight away without plan review, ash:no-plan or --no-plan", () => {
    expect(decidePhase({ issue: issue(), comments: [], planReview: false }).kind).toBe("build");
    expect(decidePhase({ issue: issue("ash:no-plan"), comments: [], planReview: true }).kind).toBe(
      "build",
    );
    expect(
      decidePhase({ issue: issue(), comments: [], planReview: true, skipPlan: true }).kind,
    ).toBe("build");
  });

  it("waits after a stop until a person adds ash:go", () => {
    const stop = comment(stopComment({ kind: "Decision", text: "A or B?" }, "plan"), "bot");
    expect(
      decidePhase({ issue: issue("ash:needs-human"), comments: [stop], planReview: true }).kind,
    ).toBe("wait");
    expect(
      decidePhase({ issue: issue("ash:needs-human", "ash:go"), comments: [stop], planReview: true })
        .kind,
    ).toBe("plan");
  });

  it("plans again when planning stopped after an earlier plan", () => {
    const comments = [plan(), comment(stopComment({ kind: "Information", text: "?" }, "plan"))];
    expect(decidePhase({ issue: issue("ash:go"), comments, planReview: true }).kind).toBe("plan");
  });

  it("builds again from the plan when building stopped", () => {
    const posted = plan();
    const comments = [posted, comment(stopComment({ kind: "Access", text: "token" }, "build"))];
    expect(decidePhase({ issue: issue("ash:go"), comments, planReview: true })).toEqual({
      kind: "build",
      plan: posted,
    });
  });

  it("refuses closed tickets and pull requests", () => {
    const refuse = (i: Parameters<typeof decidePhase>[0]["issue"]) =>
      decidePhase({ issue: i, comments: [], planReview: true }).kind;
    expect(refuse({ state: "closed", labels: [] })).toBe("refuse");
    expect(refuse({ ...issue(), pull_request: {} })).toBe("refuse");
  });

  it("acts on an open pull request when a person adds ash:go or it conflicts", () => {
    const posted = plan();
    const phase = (labels: string[], conflicted = false) =>
      decidePhase({ issue: issue(...labels), comments: [posted], planReview: true, conflicted });
    expect(phase(["ash:pr-open"]).kind).toBe("wait");
    expect(phase(["ash:pr-open", "ash:go"])).toEqual({ kind: "respond", plan: posted });
    expect(phase(["ash:pr-open"], true).kind).toBe("respond");
    expect(phase(["ash:pr-open", "ash:needs-human"], true).kind).toBe("wait");
    const failed = { comments: [posted], planReview: true, ciFailed: true };
    expect(decidePhase({ issue: issue("ash:pr-open"), ...failed }).kind).toBe("respond");
    expect(decidePhase({ issue: issue("ash:pr-open", "ash:needs-human"), ...failed }).kind).toBe(
      "wait",
    );
  });
});

describe("pull request feedback", () => {
  const since = "2026-12-19T12:00:00Z";
  const by = { login: "steview" };

  it("gathers comments, reviews and line comments since Ash last replied, oldest first", () => {
    const text = renderPullFeedback(
      {
        comments: [
          { id: 1, body: "old", created_at: "2026-12-19T11:00:00Z", html_url: "", user: by },
          {
            id: 2,
            body: `${MARKERS.prReply}\nDone`,
            created_at: "2026-12-19T12:30:00Z",
            html_url: "",
            user: by,
          },
          {
            id: 3,
            body: "Why a Vec here?",
            created_at: "2026-12-19T12:20:00Z",
            html_url: "",
            user: by,
          },
        ],
        reviews: [
          {
            body: "Rename it",
            state: "CHANGES_REQUESTED",
            submitted_at: "2026-12-19T12:10:00Z",
            user: by,
          },
          { body: "", state: "COMMENTED", submitted_at: "2026-12-19T12:11:00Z", user: by },
        ],
        lineComments: [
          {
            body: "Off by one",
            path: "src/a.rs",
            line: 7,
            created_at: "2026-12-19T12:15:00Z",
            user: by,
          },
        ],
      },
      since,
    );
    expect(text).not.toContain("old");
    expect(text).not.toContain("Done");
    expect(text.indexOf("Rename it")).toBeLessThan(text.indexOf("Off by one"));
    expect(text.indexOf("Off by one")).toBeLessThan(text.indexOf("Why a Vec"));
    expect(text).toContain("steview asked for changes");
    expect(text).toContain("steview on `src/a.rs:7`");
  });

  it("is empty when nothing new was said", () => {
    expect(renderPullFeedback({ comments: [], reviews: [], lineComments: [] }, since)).toBe("");
  });
});

describe("feedback", () => {
  it("is what people wrote after Ash last spoke", () => {
    const early = comment("before");
    const later = comment("use grams please");
    const empty = comment("   ");
    expect(feedbackSince([early, plan(), later, empty])).toEqual([later]);
    expect(feedbackSince([early])).toEqual([early]);
  });
});

describe("plans", () => {
  it("checks for a digest before the detail", () => {
    expect(planProblems("## Digest\na\n## Detail\nb")).toEqual([]);
    expect(planProblems("## Detail\nb\n## Digest\na")).toEqual([
      "the digest must come before the detail",
    ]);
    expect(planProblems("just text")).toHaveLength(2);
  });

  it("round-trips through the plan comment", () => {
    const body = planComment("## Digest\nShort.\n\n## Detail\nLong.", "opus");
    expect(body.startsWith(MARKERS.plan)).toBe(true);
    expect(body).toContain("add the `ash:go` label");
    expect(planText(comment(body))).toBe("## Digest\nShort.\n\n## Detail\nLong.\n");
  });
});

describe("stops", () => {
  it("reads the kind from the first word", () => {
    expect(parseStop("Decision: A or B?\nMore.")).toEqual({
      kind: "Decision",
      text: "A or B?\nMore.",
    });
    expect(parseStop("**Access:** need a key")).toEqual({ kind: "Access", text: "need a key" });
    expect(parseStop("Something odd")).toEqual({ kind: "Information", text: "Something odd" });
    expect(parseStop("  \n")).toBeUndefined();
  });

  it("marks plan and build stops differently", () => {
    expect(stopComment({ kind: "Gate", text: "x" }, "plan").startsWith(MARKERS.planStop)).toBe(
      true,
    );
    expect(stopComment({ kind: "Gate", text: "x" }, "build").startsWith(MARKERS.stop)).toBe(true);
  });
});

describe("reviews", () => {
  it("reads the verdict from the first line", () => {
    expect(parseReview("code_review", "VERDICT: approve\nLooks good")).toEqual({
      role: "code_review",
      verdict: "approve",
      text: "Looks good",
      evidence: false,
    });
    expect(parseReview("r", "**VERDICT:** Changes\n- fix x").verdict).toBe("changes");
  });

  it("finds evidence only in an Evidence section that points at code", () => {
    const good =
      "## Findings\nNone.\n\n## Evidence\n- AC 1: src/parse.ts:42, test `parses_empty`\n";
    expect(hasEvidence(good)).toBe(true);
    expect(hasEvidence("**Evidence**\n- lib.rs:7 covered by it_works")).toBe(true);
    expect(hasEvidence("## Findings\n- src/parse.ts:42 is wrong\n## Evidence\nLooks fine")).toBe(
      false,
    );
    expect(hasEvidence("## Evidence\nRan the tests at 12:30, all good")).toBe(false);
    expect(hasEvidence("Looks good, see src/a.ts:1")).toBe(false);
    expect(parseReview("r", `VERDICT: approve\n${good}`).evidence).toBe(true);
  });

  it("counts a missing or unclear verdict as asking for changes", () => {
    expect(parseReview("r", "").verdict).toBe("changes");
    expect(parseReview("r", "I think it is fine").verdict).toBe("changes");
  });

  it("gives the builder the failing check, or the reviews that ask for changes", () => {
    const reviews = [
      { role: "code_review", verdict: "approve" as const, text: "ok" },
      { role: "correctness_review", verdict: "changes" as const, text: "AC 2 missing" },
    ];
    expect(findings("bin/check", false, "FAILED", reviews)).toContain("FAILED");
    const text = findings("bin/check", true, "", reviews);
    expect(text).toContain("Correctness review asks for changes");
    expect(text).toContain("AC 2 missing");
    expect(text).not.toContain("Code quality");
  });
});

describe("roles", () => {
  it("falls back to the project's agent for each role", () => {
    const c = parseConfig(
      "agent:\n  model: sonnet\nroles:\n  plan: { model: opus }\n  code_review: { provider: script, script: 'true' }\n",
    );
    expect(agentSettings(c, "plan")).toMatchObject({ provider: "claude-code", model: "opus" });
    expect(agentSettings(c, "build")).toMatchObject({ provider: "claude-code", model: "sonnet" });
    expect(agentSettings(c, "code_review")).toMatchObject({ provider: "script", script: "true" });
  });

  it("gives Claude Code reviewers the strongest model unless their role names one", () => {
    const c = parseConfig("agent:\n  model: sonnet\nroles:\n  code_review: { model: haiku }\n");
    expect(agentSettings(c, "correctness_review").model).toBe("opus");
    expect(agentSettings(c, "code_review").model).toBe("haiku");
    expect(agentSettings(c, "build").model).toBe("sonnet");
    expect(agentSettings(parseConfig(""), "code_review").model).toBe("opus");
  });
});

describe("claude code output", () => {
  const line = (event: object): string => JSON.stringify(event);

  it("turns stream events into short readable lines", () => {
    expect(formatClaudeLine(line({ type: "system", subtype: "init", model: "opus" }))).toBe(
      "started (opus)",
    );
    expect(
      formatClaudeLine(
        line({
          type: "assistant",
          message: {
            content: [
              { type: "text", text: "Looking at the schema." },
              { type: "tool_use", name: "Bash", input: { command: "cargo test" } },
              { type: "tool_use", name: "Edit", input: { file_path: "src/db.rs" } },
            ],
          },
        }),
      ),
    ).toBe("Looking at the schema.\n→ $ cargo test\n→ Edit src/db.rs");
    expect(formatClaudeLine(line({ type: "user", message: { content: [] } }))).toBeUndefined();
    expect(formatClaudeLine(line({ type: "result", duration_ms: 61_400, num_turns: 9 }))).toBe(
      "finished in 61s, 9 turns",
    );
  });

  it("reads the model it used", () => {
    const out = [line({ type: "system", subtype: "init", model: "claude-x" }), "noise"].join("\n");
    expect(claudeModelUsed(out)).toBe("claude-x");
    expect(claudeModelUsed("nothing")).toBeUndefined();
  });

  // Shapes taken from Claude Code 2.1.358's own output.
  it("finds the error that stopped it, so a lost connection isn't mistaken for a question", () => {
    const failure = (...events: object[]) => claudeCode("1").failure?.(events.map(line).join("\n"));
    const init = { type: "system", subtype: "init", model: "opus" };
    const lost = "API Error: Couldn't connect through your proxy (ERR_PROXY_TUNNEL)";
    const result = { type: "result", subtype: "success", is_error: true, result: lost };
    expect(failure(init, result)).toBe(lost);
    expect(
      failure({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["x"] }),
    ).toBe("x");
    expect(failure({ type: "result", subtype: "error_max_turns", is_error: true })).toBe(
      "error_max_turns",
    );
    expect(failure(init, { ...result, is_error: false, result: "Done" })).toBeUndefined();
    expect(failure(init)).toBeUndefined();
  });

  it("starts and resumes sessions", () => {
    const agent = claudeCode("1");
    const start = agent.command({ promptPath: "/p", session: { id: "s1", resume: false } });
    const resume = agent.command({ promptPath: "/p", session: { id: "s1", resume: true } });
    expect(start).toEqual(expect.arrayContaining(["--session-id", "s1"]));
    expect(resume).toEqual(expect.arrayContaining(["--resume", "s1"]));
  });

  it("lets the script agent read its prompt path", () => {
    const cmd = scriptAgent("cat $ASH_PROMPT").command({ promptPath: "/ash/in/p.md" });
    expect(cmd.at(-1)).toContain("ASH_PROMPT=/ash/in/p.md");
  });
});

describe("exec", () => {
  it("hands over output a line at a time, even across chunks", async () => {
    const lines: string[] = [];
    await exec("sh", ["-c", "printf 'a\\nb'; sleep 0.05; printf 'c\\nd'"], {
      onLine: (l) => lines.push(l),
    });
    expect(lines).toEqual(["a", "bc", "d"]);
  });
});

describe("answers on the ticket", () => {
  it("gives the question and the answers after Ash stopped", () => {
    const text = ticketAnswers([
      comment(`${MARKERS.plan}\nThe plan`, "ash-bot"),
      comment(`${MARKERS.stop}\n### Ash needs a decision\n\nRound or reject?`, "ash-bot"),
      comment("Reject with a 422."),
    ]);
    expect(text).toContain("Round or reject?");
    expect(text).toContain("Reject with a 422.");
    expect(text).not.toContain(MARKERS.stop);
  });

  it("gives nothing when nobody answered, or Ash's last word wasn't a stop", () => {
    expect(ticketAnswers([comment(`${MARKERS.stop}\nRound or reject?`, "ash-bot")])).toBe("");
    expect(
      ticketAnswers([comment(`${MARKERS.plan}\nThe plan`, "ash-bot"), comment("Looks good")]),
    ).toBe("");
  });
});
