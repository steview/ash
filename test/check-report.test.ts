import { describe, expect, it } from "vitest";
import { CHECK_TAIL_LINES, checkReport, unverifiable } from "../src/run/run.js";
import type { ExecResult } from "../src/util/exec.js";

describe("check output", () => {
  const result = (stdout: string, extra: Partial<ExecResult> = {}): ExecResult => ({
    code: 1,
    stdout,
    stderr: "",
    timedOut: false,
    ...extra,
  });

  it("shows only the last lines of a failing check, and where the rest is", () => {
    const out = Array.from({ length: 100 }, (_, i) => `line ${String(i + 1)}`).join("\n");
    const report = checkReport(result(out), 125_000, "/runs/x/logs/check.log");
    expect(report[0]).toBe(
      `exited 1 after 2m 5s; the last ${String(CHECK_TAIL_LINES)} of 100 lines:`,
    );
    expect(report).toContain("line 100");
    expect(report).not.toContain("line 70");
    expect(report.at(-1)).toBe("full output: /runs/x/logs/check.log");
  });

  it("says when a check timed out or printed nothing", () => {
    const report = checkReport(result("", { code: 137, timedOut: true }), 4_000, "l");
    expect(report.slice(0, 2)).toEqual(["timed out after 4s:", "(no output)"]);
  });
});

describe("unverifiable checks", () => {
  const r = (code: number, timedOut = false): ExecResult => ({
    code,
    stdout: "",
    stderr: "",
    timedOut,
  });

  it("treats a check that can't start, or that the base already fails, as telling nothing", () => {
    expect(unverifiable(r(127), true)).toMatch(/wasn't found/);
    expect(unverifiable(r(126), true)).toMatch(/isn't executable/);
    expect(unverifiable(r(125), null)).toMatch(/couldn't start/);
    expect(unverifiable(r(1), false)).toMatch(/already fails on the base/);
    expect(unverifiable(r(1, true), false)).toMatch(/timed out/);
  });

  it("counts an ordinary failure or a timeout on a healthy base as the change's", () => {
    expect(unverifiable(r(1), true)).toBeUndefined();
    expect(unverifiable(r(101), null)).toBeUndefined();
    expect(unverifiable(r(137, true), true)).toBeUndefined();
  });
});
