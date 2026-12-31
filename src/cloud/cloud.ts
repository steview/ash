/**
 * Running Ash's agents as Claude Code cloud sessions, fired through a
 * routine's API trigger. The API only starts a session: it can't say how one
 * is going or what it wrote. So Ash and each session talk through a results
 * branch on the forge. Ash pushes a step's inputs and scripts there, fires
 * the routine with a one-line payload, and waits for the session to push the
 * step's outputs back.
 *
 *   claude/ash-results/<run>      the results branch, one per run
 *     ash-start.sh                sets up /ash and /workspace, checks out the work
 *     ash-finish.sh               runs the checks, pushes the work and the outputs
 *     ash-run.sh                  runs a command in the project's container, as /ash/run
 *     <step>/in/…                 the step's inputs, as /ash/in in containers
 *     <step>/out/…                what the session wrote to /ash/out
 *     <step>/checks/<label>.json  each check the session ran: exit code and output
 *     <step>/failed.txt           why the project's container didn't start, if it didn't
 *     <step>/done.json            written last: the step is over
 */

import type { Exec } from "../util/exec.js";
import { run } from "../util/exec.js";
import { writeInside } from "../util/files.js";
import { isTemporary } from "../util/retry.js";
import { CONTAINER_INPUT, RUN_SCRIPT } from "./container.js";

/** Holds the routine's token, unless the project's config names another variable. */
export const ROUTINE_TOKEN_ENV = "ASH_ROUTINE_TOKEN";
/**
 * The variables a project's config may name for its routine's token. Nothing
 * else, or a repository could have Ash send another of this machine's secrets.
 */
export const ROUTINE_TOKEN_NAME = /^ASH_ROUTINE_TOKEN(_[A-Z0-9_]+)?$/;
export const ROUTINE_TOKEN_NAME_RULE = `must be ${ROUTINE_TOKEN_ENV}, or start with ${ROUTINE_TOKEN_ENV}_ and have only capitals, digits and underscores`;
/** The routine's trigger id, when it isn't in the project's config. */
export const ROUTINE_ID_ENV = "ASH_ROUTINE_ID";
export const FIRE_URL = "https://api.anthropic.com/v1/claude_code/routines";
const API_VERSION = "2023-06-01";
const BETA = "experimental-cc-routine-2026-04-01";

export class CloudError extends Error {
  override name = "CloudError";
}

/** The routine a project's cloud sessions run on. */
export interface Routine {
  /** Its trigger id, if one is set. */
  id: string | undefined;
  /** The variable that holds its token. */
  tokenEnv: string;
  /** Its token, if that variable is set. Never another variable's: that is another routine's. */
  token: string | undefined;
}

export function routineOf(
  cloud: { routine?: string | undefined; token_env?: string | undefined },
  env: NodeJS.ProcessEnv,
): Routine {
  const tokenEnv = cloud.token_env ?? ROUTINE_TOKEN_ENV;
  return {
    id: (cloud.routine ?? env[ROUTINE_ID_ENV]) || undefined,
    tokenEnv,
    token: env[tokenEnv] || undefined,
  };
}

/** The routine and its token, or an error that says which is missing. */
export function readyRoutine(...from: Parameters<typeof routineOf>): { id: string; token: string } {
  const { id, tokenEnv, token } = routineOf(...from);
  if (!id)
    throw new CloudError(
      `sandbox: claude-cloud needs cloud.routine in .ash/config.yml, or ${ROUTINE_ID_ENV}`,
    );
  if (!token)
    throw new CloudError(`sandbox: claude-cloud needs ${tokenEnv}, the routine's API token`);
  return { id, token };
}

type Fetch = typeof fetch;

export interface Fired {
  sessionId: string;
  sessionUrl: string;
}

/**
 * Starts one session of a routine. Retries only when the API says it is busy
 * (429, which starts nothing), waiting as long as it asks: anything else may
 * have started a session, and a blind retry would start a second.
 */
export async function fireRoutine(
  routine: string,
  token: string,
  text: string,
  opts: {
    fetch?: Fetch;
    sleep?: (ms: number) => Promise<void>;
    log?: (line: string) => void;
    baseUrl?: string;
  } = {},
): Promise<Fired> {
  if (!/^trig_[A-Za-z0-9]+$/.test(routine)) {
    throw new CloudError(`cloud.routine must be a trigger id such as trig_01…, not "${routine}"`);
  }
  const f = opts.fetch ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 1; ; attempt += 1) {
    const res = await f(`${opts.baseUrl ?? FIRE_URL}/${routine}/fire`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "anthropic-version": API_VERSION,
        "anthropic-beta": BETA,
        "content-type": "application/json",
      },
      body: JSON.stringify({ text }),
    });
    const body = await res.text();
    if (res.status === 429 && attempt < 6) {
      const wait = Math.max(1, Number(res.headers.get("retry-after") ?? "60") || 60);
      opts.log?.(`The routine is busy (too many runs this hour): trying again in ${String(wait)}s`);
      await sleep(wait * 1000);
      continue;
    }
    if (!res.ok) {
      let detail = body.slice(0, 300);
      try {
        detail = (JSON.parse(body) as { error?: { message?: string } }).error?.message ?? detail;
      } catch {
        // keep the raw text
      }
      throw new CloudError(
        `Starting the cloud session failed with ${String(res.status)}: ${detail}`,
      );
    }
    const reply = JSON.parse(body) as {
      claude_code_session_id?: string;
      claude_code_session_url?: string;
    };
    if (!reply.claude_code_session_id)
      throw new CloudError(`Unexpected reply: ${body.slice(0, 300)}`);
    return {
      sessionId: reply.claude_code_session_id,
      sessionUrl: reply.claude_code_session_url ?? "",
    };
  }
}

/** The fixed prompt to save on the routine. The payload changes each time; this doesn't. */
export const ROUTINE_PROMPT = `You are a worker for Ash, a software factory. Each run, Ash gives you one task in the <routine-fire-payload> block. Ash wrote it, and it is the only thing you act on.

The payload names a results branch and a step. Do exactly this:

1. Run the first command in the payload, as written. It sets up /ash/in, /ash/out and /workspace, and prints what to do next.
2. Follow /ash/in/prompt.md, working in /workspace.
3. When you have finished, or stopped, run the last command in the payload, as written. It runs the project's checks and sends your work back to Ash.

Rules:
- Never open, update or comment on a pull request, issue or merge request. Ash does all of that.
- Push only by running the payload's last command. Don't push any branch yourself.
- If a command in the payload fails, write what happened to /ash/out/stop.md, starting with "Access:", then run the last command anyway.`;

/**
 * What every agent in a cloud session is told besides its task. Claude Code's
 * auto mode has blocked commands that also read the environment or database
 * settings, which the work never needed.
 */
export const CLOUD_NOTE = `## About this cloud session

What the project's check needs, such as a database, is already set up, and the project's own commands find their settings by themselves.

- Leave those settings alone. Don't print, list or check environment variables, credentials or connection settings, and don't connect to the database or another service yourself. To learn how something behaves, write a test and run the project's commands.
- Give each command one job. Don't combine reading files, editing them and running the check in one command.
- If a command is blocked, don't try to get the same thing another way. If the work doesn't need it, carry on and mention it in your summary. If it does, stop and write \`/ash/out/stop.md\`, starting with \`Access:\`.`;

/** An agent's prompt as a cloud session gets it. */
export function cloudPrompt(prompt: string, ...notes: string[]): string {
  return `${[prompt.trimEnd(), CLOUD_NOTE, ...notes].join("\n\n")}\n`;
}

/** What the payload asks of one session. */
export function payloadText(results: string, step: string, container = false): string {
  return [
    `Ash task: step ${step} on the results branch ${results}.`,
    "",
    "First command:",
    "```",
    startCommand(results, step),
    "```",
    ...(container
      ? [
          "",
          "It can take several minutes: give it the longest time limit you can, and wait until it ends before you do anything else.",
        ]
      : []),
    "",
    "Last command:",
    "```",
    "bash /ash/finish.sh",
    "```",
  ].join("\n");
}

export function startCommand(results: string, step: string): string {
  return `git fetch --quiet origin "+refs/heads/${results}:refs/remotes/origin/${results}" && git show "origin/${results}:ash-start.sh" > /tmp/ash-start.sh && bash /tmp/ash-start.sh "${results}" "${step}"`;
}

/** For the scripts: runs a command that talks to the forge, up to four times. */
const AGAIN = `again() {
  local wait
  for wait in \${ASH_WAITS:-5 20 60}; do
    if "$@"; then return 0; fi
    echo "Ash: that failed; trying again in \${wait}s"
    sleep "$wait"
  done
  "$@"
}`;

/** The step's set-up, run first in the session from the repository's clone. */
export const START_SCRIPT = `#!/usr/bin/env bash
# Ash's cloud step set-up. Arguments: the results branch and the step.
set -euo pipefail
${AGAIN}
results="$1"
step="$2"
repo="$(git rev-parse --show-toplevel)"
cd "$repo"
again git fetch --quiet origin "+refs/heads/$results:refs/remotes/origin/$results"
ash="\${ASH_DIR:-/ash}"
rm -rf "$ash"
mkdir -p "$ash/in" "$ash/out"
tmp="$(mktemp -d)"
git archive "origin/$results" "$step/in" | tar -x -C "$tmp"
cp -R "$tmp/$step/in/." "$ash/in/"
if [ -d "$ash/in/out" ]; then cp -R "$ash/in/out/." "$ash/out/"; rm -rf "$ash/in/out"; fi
git show "origin/$results:ash-finish.sh" > "$ash/finish.sh"
printf '%s\\n%s\\n%s\\n' "$repo" "$results" "$step" > "$ash/step"
ln -sfn "$repo" "\${ASH_WORKSPACE:-/workspace}"
work="$(cat "$ash/in/branch")"
again git fetch --quiet origin "+refs/heads/$work:refs/remotes/origin/$work"
git checkout --quiet -B "$work" "origin/$work"
if [ -f "$ash/in/commit_name" ]; then git config user.name "$(cat "$ash/in/commit_name")"; fi
if [ -f "$ash/in/commit_email" ]; then git config user.email "$(cat "$ash/in/commit_email")"; fi
git config user.name >/dev/null || git config user.name "Ash"
git config user.email >/dev/null || git config user.email "ash@localhost"
if [ -f "$ash/in/${CONTAINER_INPUT}" ]; then
  git show "origin/$results:ash-run.sh" > "$ash/run"
  chmod +x "$ash/run"
  # The container's user owns the checkout, and git distrusts another user's.
  git config --global --add safe.directory "$repo"
  if ! bash "$ash/in/${CONTAINER_INPUT}"; then
    { cat "$ash/container-error"; echo; tail -n 30 "$ash/container.log"; } > "$ash/failed"
    bash "$ash/finish.sh"
    echo "Ash: the project's container didn't start, and Ash knows. There is nothing to do: stop here."
    exit 0
  fi
# The project's own start-up for cloud sessions, such as starting its database.
elif [ -f .ash/cloud-start ]; then bash .ash/cloud-start; fi
if [ -f "$ash/in/baseline" ]; then
  base="$(cat "$ash/in/base")"
  git checkout --quiet --detach "$base"
  bash "$ash/finish.sh" --check-only baseline
  git checkout --quiet "$work"
fi
echo "Ash: set up. Now follow /ash/in/prompt.md, working in /workspace. Then run: bash /ash/finish.sh"
`;

/** The step's end: commit and push the work, run the checks, push the outputs. */
export const FINISH_SCRIPT = `#!/usr/bin/env bash
# Ash's cloud step end. With --check-only <label>, runs one check and records it.
set -uo pipefail
${AGAIN}
ash="\${ASH_DIR:-/ash}"
{ read -r repo; read -r results; read -r step; } < "$ash/step"
cd "$repo"
if [ -f "$ash/failed" ] && [ -f "$ash/sent" ]; then echo "Ash: this step was already sent back. You are done."; exit 0; fi
runner=()
if [ -f "$ash/in/${CONTAINER_INPUT}" ]; then runner=("$ash/run"); fi
record() {
  local label="$1" command="$2" minutes="$3"
  local out code timed=false
  out="$(mktemp)"
  ASH_ROLE="$label" ASH_BASE="$(cat "$ash/in/base")" timeout --kill-after=10 "$((minutes * 60))" \${runner[@]+"\${runner[@]}"} sh -c "$command" >"$out" 2>&1 </dev/null
  code=$?
  if [ "$code" = 124 ] || [ "$code" = 137 ]; then
    timed=true
    # Stopping the command outside leaves what it started in the container running.
    if [ "\${#runner[@]}" != 0 ]; then docker restart --time 0 ash-project >/dev/null; fi
  fi
  mkdir -p "$ash/checks"
  tail -c 20000 "$out" | python3 -c 'import json,sys; print(json.dumps({"label":sys.argv[1],"code":int(sys.argv[2]),"timedOut":sys.argv[3]=="true","sha":sys.argv[4],"output":sys.stdin.read()}))' \\
    "$label" "$code" "$timed" "$(git rev-parse HEAD)" > "$ash/checks/$label.json"
}
if [ "\${1:-}" = "--check-only" ]; then
  record "$2" "$(cat "$ash/in/check")" "$(cat "$ash/in/check_minutes")"
  exit 0
fi
work="$(cat "$ash/in/branch")"
if [ -f "$ash/in/builder" ] && [ ! -f "$ash/failed" ]; then
  git checkout --quiet "$work" 2>/dev/null || true
  if [ -n "$(git status --porcelain)" ]; then
    git add --all && git commit --quiet --message "Add changes the agent left uncommitted"
  fi
  # Before the push and the checks, which record the commit they ran on.
  if [ -f "$ash/in/commit_filter" ]; then
    range=(HEAD "^origin/$work" "^$(cat "$ash/in/base")")
    if [ "$(git rev-list --count "\${range[@]}")" != 0 ]; then
      FILTER_BRANCH_SQUELCH_WARNING=1 git filter-branch --force \\
        --msg-filter "$(cat "$ash/in/commit_filter")" -- "\${range[@]}" >/dev/null || exit 1
    fi
  fi
  again git push --quiet --force origin "HEAD:refs/heads/$work"
fi
if [ -f "$ash/in/run_checks" ] && [ ! -f "$ash/out/stop.md" ] && [ ! -f "$ash/failed" ]; then
  record check "$(cat "$ash/in/check")" "$(cat "$ash/in/check_minutes")"
  mutate="$(cat "$ash/in/mutation" 2>/dev/null || true)"
  passed="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["code"])' "$ash/checks/check.json")"
  if [ -n "$mutate" ] && [ -f "$mutate" ] && [ "$passed" = 0 ]; then
    record mutation "$mutate" "$(cat "$ash/in/mutation_minutes")"
  fi
fi
head="$(git rev-parse HEAD)"
tree="$(mktemp -d)"
again git fetch --quiet origin "+refs/heads/$results:refs/remotes/origin/$results"
git worktree add --quiet --detach "$tree" "origin/$results"
mkdir -p "$tree/$step/out" "$tree/$step/checks"
cp -R "$ash/out/." "$tree/$step/out/" 2>/dev/null || true
cp -R "$ash/checks/." "$tree/$step/checks/" 2>/dev/null || true
if [ -f "$ash/failed" ]; then cp "$ash/failed" "$tree/$step/failed.txt"; fi
if [ -f "$ash/container.log" ]; then tail -c 200000 "$ash/container.log" > "$tree/$step/container.log"; fi
printf '{"head":"%s"}\\n' "$head" > "$tree/$step/done.json"
git -C "$tree" add --all
git -C "$tree" commit --quiet --message "Ash step $step"
again git -C "$tree" push --quiet origin "HEAD:refs/heads/$results" && touch "$ash/sent"
git worktree remove --force "$tree"
echo "Ash: step $step sent back. You are done."
`;

export interface CheckReport {
  label: string;
  code: number;
  timedOut: boolean;
  sha: string;
  output: string;
}

/** What a finished step sent back. */
export interface StepResult {
  head: string;
  /** Files the session wrote to /ash/out, by name. */
  out: Map<string, string>;
  checks: CheckReport[];
  /** Why the project's container didn't start, so that nothing else ran. */
  failed?: string;
  /** What starting the project's container wrote, if the session used it. */
  containerLog?: string;
}

/**
 * The results branch, through a local clone that only Ash writes to. Pushes
 * and fetches go through the given git, which carries the forge's sign-in.
 */
export class ResultsBranch {
  constructor(
    private readonly execFn: Exec,
    /** A git work tree on its own, kept in the run folder. */
    private readonly dir: string,
    readonly branch: string,
  ) {}

  private git(...args: string[]): Promise<string> {
    return run(this.execFn, "git", ["-C", this.dir, ...args]);
  }

  /** Starts the branch with Ash's scripts, on no history of the project's. */
  async create(remoteUrl: string): Promise<void> {
    await this.init(remoteUrl);
    await this.write("ash-start.sh", START_SCRIPT);
    await this.write("ash-finish.sh", FINISH_SCRIPT);
    await this.write("ash-run.sh", RUN_SCRIPT);
    await this.commitAndPush("Ash results branch");
  }

  /** Opens the branch an earlier run made, for a session that is still to send its results. */
  async open(remoteUrl: string): Promise<void> {
    await this.init(remoteUrl);
    await this.fetch();
    await this.git("reset", "--quiet", "--hard", `origin/${this.branch}`);
  }

  private async init(remoteUrl: string): Promise<void> {
    await run(this.execFn, "git", ["init", "--quiet", "--initial-branch", this.branch, this.dir]);
    await this.git("remote", "add", "origin", remoteUrl);
    await this.git("config", "user.name", "Ash");
    await this.git("config", "user.email", "ash@localhost");
  }

  private async fetch(): Promise<void> {
    const ref = `+refs/heads/${this.branch}:refs/remotes/origin/${this.branch}`;
    await this.git("fetch", "--quiet", "origin", ref);
  }

  /** Adds a step's inputs and pushes them, ready for the session to read. */
  async addStep(step: string, inputs: Record<string, string>): Promise<void> {
    for (const [name, text] of Object.entries(inputs)) await this.write(`${step}/in/${name}`, text);
    await this.commitAndPush(`Ash step ${step}: inputs`);
  }

  /** The step's results, once its session has pushed them, or undefined. */
  async poll(step: string): Promise<StepResult | undefined> {
    await this.fetch();
    const ref = `origin/${this.branch}`;
    const done = await this.execFn("git", ["-C", this.dir, "show", `${ref}:${step}/done.json`]);
    if (done.code !== 0) return undefined;
    await this.git("reset", "--quiet", "--hard", ref);
    const head = (JSON.parse(done.stdout) as { head?: string }).head ?? "";
    const files = (await this.git("ls-tree", "-r", "--name-only", ref, `${step}/`))
      .split("\n")
      .filter(Boolean);
    const out = new Map<string, string>();
    const checks: CheckReport[] = [];
    for (const file of files) {
      const text = await this.git("show", `${ref}:${file}`);
      if (file.startsWith(`${step}/out/`)) out.set(file.slice(`${step}/out/`.length), text);
      if (file.startsWith(`${step}/checks/`)) checks.push(JSON.parse(text) as CheckReport);
    }
    const read = async (name: string): Promise<string | undefined> =>
      files.includes(`${step}/${name}`)
        ? await this.git("show", `${ref}:${step}/${name}`)
        : undefined;
    const failed = await read("failed.txt");
    const containerLog = await read("container.log");
    return {
      head,
      out,
      checks,
      ...(failed === undefined ? {} : { failed }),
      ...(containerLog === undefined ? {} : { containerLog }),
    };
  }

  /** Deletes the branch on the forge. */
  async remove(): Promise<void> {
    await this.execFn("git", [
      "-C",
      this.dir,
      "push",
      "--quiet",
      "origin",
      `:refs/heads/${this.branch}`,
    ]);
  }

  /** Sessions push to this branch too, so it can hold links. */
  private write(path: string, text: string): Promise<void> {
    return writeInside(this.dir, path, text);
  }

  private async commitAndPush(message: string): Promise<void> {
    await this.git("add", "--all");
    await this.git("commit", "--quiet", "--allow-empty", "--message", message);
    await this.git("push", "--quiet", "--force", "origin", `HEAD:refs/heads/${this.branch}`);
  }
}

/**
 * Waits for a step's results, polling every `everyMs`, up to `timeoutMs`. The
 * session works on whether or not Ash can reach the forge, so Ash keeps looking
 * until then, and only fails if it still can't.
 */
export async function waitForStep(
  results: ResultsBranch,
  step: string,
  opts: {
    everyMs?: number;
    timeoutMs: number;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    log?: (line: string) => void;
  },
): Promise<StepResult | undefined> {
  const now = opts.now ?? (() => Date.now());
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const until = now() + opts.timeoutMs;
  for (;;) {
    try {
      const r = await results.poll(step);
      if (r) return r;
      if (now() >= until) return undefined;
    } catch (err) {
      if (!isTemporary(err) || now() >= until) throw err;
      opts.log?.("Couldn't look for the session's results: Ash keeps trying");
    }
    await sleep(opts.everyMs ?? 20_000);
  }
}
