import { describe, expect, it } from "vitest";
import { notifyRun, payload, summaryLine, type RunSummary } from "../src/notify/notify.js";
import { parseConfig } from "../src/project/config.js";

const run: RunSummary = {
  ticket: "o/r#57",
  title: "Add serving sizes",
  outcome: "pr-opened",
  pullRequest: "https://github.com/o/r/pull/70",
  comment: null,
  error: null,
  stop: null,
};

describe("notifications", () => {
  it("says what happened in one line with a link", () => {
    expect(summaryLine(run)).toBe(
      'Ash opened a pull request on o/r#57 "Add serving sizes": https://github.com/o/r/pull/70',
    );
    expect(
      summaryLine({
        ...run,
        outcome: "stopped",
        pullRequest: null,
        comment: "https://github.com/o/r/issues/57#c1",
        stop: { kind: "Decision", text: "Which table?\nmore" },
      }),
    ).toBe(
      'Ash stopped and needs a person on o/r#57 "Add serving sizes" (Decision: Which table?): https://github.com/o/r/issues/57#c1',
    );
    expect(payload("slack", run)).toEqual({ text: summaryLine(run) });
    expect(payload("webhook", run)).toMatchObject({ event: "run.finished", outcome: "pr-opened" });
  });

  it("sends to each target that wants the outcome, with its URL from the environment", async () => {
    const config = parseConfig(
      "notify:\n  - { type: slack, url_env: SLACK_URL, on: [stopped, draft-pr-opened] }\n  - { type: webhook, url_env: HOOK_URL }\n  - { type: webhook, url_env: MISSING_URL }\n",
    );
    const sent: string[] = [];
    const post = async (url: string) => {
      await Promise.resolve();
      sent.push(url);
      return url.includes("broken") ? 500 : 200;
    };
    const env = { SLACK_URL: "https://hooks.slack.test/x", HOOK_URL: "https://broken.test" };
    expect(await notifyRun(config, run, env, post)).toEqual([
      "Notifying webhook failed with 500",
      "Not notifying webhook: MISSING_URL isn't set",
    ]);
    expect(sent).toEqual(["https://broken.test"]);
    expect(await notifyRun(config, { ...run, outcome: "stopped" }, env, post)).toContain(
      "Notified slack",
    );
    expect(() => parseConfig("notify: [{ type: slack, url_env: 'https://x' }]")).toThrow();
  });
});
