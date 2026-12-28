import { readdir, realpath } from "node:fs/promises";
import { exec, type ExecOptions, type ExecResult } from "../src/util/exec.js";

const VALUED = new Set([
  "--entrypoint",
  "--env",
  "--label",
  "--mount",
  "--name",
  "--network",
  "--network-alias",
  "--user",
  "--workdir",
]);

/** What a `docker run` command line asks for. */
export interface FakeRun {
  name: string;
  env: string[];
  /** Host folders by where the container sees them, longest first. */
  mounts: [target: string, source: string][];
  workdir: string | undefined;
  image: string;
  command: string[];
}

export function parseRun(args: readonly string[]): FakeRun | undefined {
  if (args[0] !== "run") return undefined;
  const r: FakeRun = { name: "", env: [], mounts: [], workdir: undefined, image: "", command: [] };
  let i = 1;
  for (; args[i]?.startsWith("--"); i += 1) {
    const flag = args[i] ?? "";
    if (!VALUED.has(flag)) continue;
    i += 1;
    const value = args[i] ?? "";
    if (flag === "--name") r.name = value;
    if (flag === "--env") r.env.push(value);
    if (flag === "--workdir") r.workdir = value;
    const mount = /^type=bind,source=([^,]+),target=([^,]+)/.exec(value);
    if (flag === "--mount" && mount) r.mounts.push([mount[2] ?? "", mount[1] ?? ""]);
  }
  r.mounts.sort((a, b) => b[0].length - a[0].length);
  r.image = args[i] ?? "";
  r.command = args.slice(i + 1);
  return r;
}

/** An agent, a project's screenshots or Ash's git, but not a check, which these tests leave out. */
export const isWorker = (r: FakeRun): boolean =>
  r.command[0] === "git" || /ASH_PROMPT|ASH_SCREENSHOTS/.test(r.command.at(-1) ?? "");

/**
 * Runs a container's command on this machine, with its folders swapped in and
 * `IN_CONTAINER` set, so that a test can tell what ran in one from what ran
 * beside it.
 */
export async function runLocally(
  r: FakeRun,
  opts: ExecOptions = {},
  env: Record<string, string> = {},
): Promise<ExecResult> {
  const local = (text: string): string =>
    r.mounts.reduce((t, [target, source]) => t.replaceAll(target, source), text);
  const [cmd = "true", ...args] = r.command.map(local);
  const own = Object.fromEntries(
    r.env
      .filter((e) => e.includes("="))
      .map((e) => [e.slice(0, e.indexOf("=")), local(e.slice(e.indexOf("=") + 1))]),
  );
  return exec(cmd, args, {
    ...opts,
    ...(r.workdir ? { cwd: local(r.workdir) } : {}),
    // A root host hands the folders to another user, whose git this stands in for.
    env: {
      ...process.env,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "safe.directory",
      GIT_CONFIG_VALUE_0: "*",
      ...own,
      ...env,
      IN_CONTAINER: "1",
    },
  });
}

/** Whether a path is in, or is, a folder that a container could write to. */
export async function isUnder(path: string, folder: string): Promise<boolean> {
  const [a, b] = await Promise.all([path, folder].map((p) => realpath(p).catch(() => p)));
  return a === b || (a ?? "").startsWith(`${b ?? ""}/`);
}

export const listed = (dir: string): Promise<string[]> => readdir(dir).catch(() => []);
