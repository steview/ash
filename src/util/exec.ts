import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";

export interface ExecOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Text written to the command's standard input. */
  input?: string;
  /** Append everything the command prints to this file. */
  logFile?: string;
  /** Also echo output to this process's output as it arrives. */
  echo?: boolean;
  /** Kill the command after this many milliseconds. */
  timeoutMs?: number;
  /**
   * Start the command in its own process group, so a Ctrl-C meant for Ash
   * doesn't also stop it. Used by `ash serve`, which lets runs finish.
   */
  detached?: boolean;
  /** Called with each complete line of standard output, as it arrives. */
  onLine?: (line: string) => void;
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** Runs a command and collects its output. Never throws for a non-zero exit. */
export type Exec = (
  cmd: string,
  args: readonly string[],
  opts?: ExecOptions,
) => Promise<ExecResult>;

/** Hands on each complete line of text that arrives in pieces. `final` ends the last one. */
export function byLine(onLine: (line: string) => void): (text: string, final?: boolean) => void {
  let partial = "";
  return (text, final = false) => {
    partial += text;
    const lines = partial.split("\n");
    partial = final ? "" : (lines.pop() ?? "");
    for (const line of lines) if (line || !final) onLine(line);
  };
}

export const exec: Exec = (cmd, args, opts = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: opts.detached ?? false,
    });
    const log = opts.logFile ? createWriteStream(opts.logFile, { flags: "a" }) : undefined;
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const emitLines = byLine((line) => opts.onLine?.(line));
    const timer =
      opts.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            child.kill("SIGTERM");
          }, opts.timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      emitLines(chunk.toString());
      log?.write(chunk);
      if (opts.echo) process.stdout.write(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
      log?.write(chunk);
      if (opts.echo) process.stderr.write(chunk);
    });
    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      log?.end();
      reject(err);
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      emitLines("", true);
      log?.end();
      resolve({ code: code ?? 1, stdout, stderr, timedOut });
    });
    // A command that exits without reading its input closes the pipe; that is not an error.
    child.stdin.on("error", () => undefined);
    child.stdin.end(opts.input ?? "");
  });

/** A command that ended with an error. */
export class CommandError extends Error {
  constructor(
    readonly cmd: string,
    readonly args: readonly string[],
    readonly result: ExecResult,
  ) {
    const detail = (result.stderr || result.stdout).trim().split("\n").slice(-20).join("\n");
    super(`${cmd} ${args.join(" ")} failed (exit ${String(result.code)}):\n${detail}`);
  }
}

/** Runs a command and throws with its output if it fails. Returns trimmed stdout. */
export async function run(
  execFn: Exec,
  cmd: string,
  args: readonly string[],
  opts?: ExecOptions,
): Promise<string> {
  const r = await execFn(cmd, args, opts);
  if (r.code !== 0) throw new CommandError(cmd, args, r);
  return r.stdout.trim();
}
