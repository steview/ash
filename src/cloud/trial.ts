import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { Config } from "../project/config.js";
import type { Exec } from "../util/exec.js";
import { run } from "../util/exec.js";
import { isTemporary } from "../util/retry.js";
import { fireRoutine, payloadText, ResultsBranch, waitForStep, type CheckReport } from "./cloud.js";
import { CONTAINER_INPUT, containerFor } from "./container.js";

/** What a trial session showed. */
export interface Trial {
  sessionUrl: string;
  /** The project's check, or undefined if the base branch doesn't have it yet. */
  check?: CheckReport;
  /** Why the session stopped, in its own words. */
  stopped?: string;
  /** Why the project's container didn't start. */
  failed?: string;
  /** False if nothing came back in time. */
  answered: boolean;
}

export interface TrialOptions {
  routine: { id: string; token: string };
  cloneUrl: string;
  config: Config;
  env: NodeJS.ProcessEnv;
  say: (line: string) => void;
  everyMs?: number;
  /** How long to wait before saying what may be wrong. */
  patienceMs?: number;
  timeoutMs?: number;
}

const STEP = "1-trial";
const PROMPT =
  "This is a test of the connection, and there is nothing to change. Don't edit any file: run the last command now.";

/**
 * Starts one session on a routine, as a ticket would, and has it run the
 * project's check on the base branch. A token can't be tested any other way,
 * and this also shows that the routine has the right repository, prompt and
 * environment. Leaves nothing on the forge.
 */
export async function tryRoutine(exec: Exec, opts: TrialOptions): Promise<Trial> {
  const { routine, cloneUrl, config, say } = opts;
  const checkMinutes = config.timeouts.check_minutes;
  const folder = await mkdtemp(join(tmpdir(), "ash-trial-"));
  const dir = join(folder, "results");
  const id = `trial-${randomBytes(6).toString("hex")}`;
  const work = `claude/ash-work/${id}`;
  const git = (...args: string[]): Promise<string> => run(exec, "git", ["-C", dir, ...args]);
  const results = new ResultsBranch(exec, dir, `claude/ash-results/${id}`);
  let created = false;
  try {
    await results.create(cloneUrl);
    created = true;
    await git("fetch", "--quiet", "origin", `+refs/heads/${config.base}:refs/ash/base`);
    const base = await git("rev-parse", "refs/ash/base");
    await git("push", "--quiet", "origin", `${base}:refs/heads/${work}`);
    // A command with arguments isn't a file to look for.
    const hasCheck =
      /\s/.test(config.check) ||
      !config.check.includes("/") ||
      (
        await exec("git", [
          "-C",
          dir,
          "cat-file",
          "-e",
          `${base}:${config.check.replace(/^\.\//, "")}`,
        ])
      ).code === 0;
    // Without a check there is nothing to run in the container, and maybe no Containerfile yet.
    const container =
      config.cloud.container && hasCheck
        ? (
            await containerFor(config, {
              base,
              ticket: id,
              fileAt: async (path) => {
                const shown = await exec("git", ["-C", dir, "show", `${base}:${path}`]);
                return shown.code === 0 ? shown.stdout : "";
              },
              env: opts.env,
              services: true,
            })
          ).script
        : undefined;
    await results.addStep(STEP, {
      "prompt.md": PROMPT,
      branch: work,
      base,
      check: config.check,
      check_minutes: String(checkMinutes),
      ...(container === undefined ? {} : { [CONTAINER_INPUT]: container }),
      ...(hasCheck ? { run_checks: "" } : {}),
    });
    const fired = await fireRoutine(
      routine.id,
      routine.token,
      payloadText(results.branch, STEP, container !== undefined),
      { log: say },
    );
    say(`testing in ${fired.sessionUrl}`);
    const every = { log: say, ...(opts.everyMs !== undefined ? { everyMs: opts.everyMs } : {}) };
    const timeoutMs = opts.timeoutMs ?? (checkMinutes + (container ? 30 : 15)) * 60_000;
    const patienceMs = Math.min(opts.patienceMs ?? 5 * 60_000, timeoutMs);
    let result = await waitForStep(results, STEP, { ...every, timeoutMs: patienceMs }).catch(
      (err: unknown) => {
        // The forge can't be reached for now, but there is still time left to look again.
        if (isTemporary(err) && timeoutMs > patienceMs) return undefined;
        throw err;
      },
    );
    if (!result && timeoutMs > patienceMs) {
      say(
        "nothing back yet. A slow set-up or check can take a while. If the session has already stopped, the routine may have the wrong repository or prompt",
      );
      result = await waitForStep(results, STEP, { ...every, timeoutMs: timeoutMs - patienceMs });
    }
    const check = result?.checks.find((c) => c.label === "check");
    const stopped = result?.out.get("stop.md")?.trim();
    return {
      sessionUrl: fired.sessionUrl,
      answered: result !== undefined,
      ...(check ? { check } : {}),
      ...(stopped ? { stopped } : {}),
      ...(result?.failed === undefined ? {} : { failed: result.failed.trim() }),
    };
  } finally {
    if (created) {
      await results.remove();
      await exec("git", ["-C", dir, "push", "--quiet", "origin", `:refs/heads/${work}`]);
    }
    await rm(folder, { recursive: true, force: true });
  }
}
