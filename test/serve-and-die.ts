/**
 * `ash serve` as a process of its own, for `crash.test.ts` to start and kill.
 * Its code host and tracker are a file, which outlives it, and containers run
 * on this machine. It ends by itself once it has nothing left to do.
 *
 *   node --import tsx test/serve-and-die.ts <folder> [<event> before|after]
 *
 * With an event, it kills itself just before or after that happens: nothing
 * that Ash would do on its way out gets done.
 */

import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Daemon } from "../src/daemon/daemon.js";
import { Store } from "../src/daemon/store.js";
import type { Comment, Hosts, LabelChange, NewPull, PullRequest } from "../src/hosts/types.js";
import { runTicket } from "../src/run/run.js";
import { exec, run, type Exec } from "../src/util/exec.js";
import { parseRun, runLocally } from "./fake-container.js";

/** What the code host and tracker hold. */
export interface World {
  labels: string[];
  released: string[];
  comments: Comment[];
  pulls: PullRequest[];
  onPull: Comment[];
}

const [dir = "", fatal, when] = process.argv.slice(2);
const origin = join(dir, "origin.git");
const file = join(dir, "world.json");
const world = JSON.parse(readFileSync(file, "utf8")) as World;
const save = (): void => {
  writeFileSync(`${file}.new`, JSON.stringify(world));
  renameSync(`${file}.new`, file);
};

const seen = new Map<string, number>();
/** Does something under a name that says which time it is, such as `check 2`. */
async function event<T>(what: string, work: () => Promise<T> | T): Promise<T> {
  const n = (seen.get(what) ?? 0) + 1;
  seen.set(what, n);
  const name = `${what} ${String(n)}`;
  const die = (at: string): void => {
    if (name === fatal && when === at) process.kill(process.pid, "SIGKILL");
  };
  die("before");
  const result = await work();
  appendFileSync(join(dir, "events"), `${name}\n`);
  die("after");
  return result;
}

const execFn: Exec = async (cmd, args, opts) => {
  if (cmd === "git") {
    const words = args.filter((a) => !a.startsWith("-"));
    const what = words.find((a) =>
      ["push", "fetch", "clone", "update-ref", "worktree"].includes(a),
    );
    return what ? event(`git ${what}`, () => exec(cmd, args, opts)) : exec(cmd, args, opts);
  }
  const r = parseRun(args);
  if (!r?.mounts.length) return { code: 0, stdout: "", stderr: "", timedOut: false };
  const role = r.env.find((e) => e.startsWith("ASH_ROLE="))?.slice(9);
  const go = () => runLocally(r, opts);
  return role ? event(role, go) : event(`workspace ${r.command[5] ?? ""}`, go);
};

const comment = (to: Comment[], body: string): Comment => {
  const c: Comment = {
    id: to.length + 1,
    body,
    created_at: new Date().toISOString(),
    html_url: `https://x/comment/${String(to.length + 1)}`,
    user: { login: "ash" },
  };
  to.push(c);
  save();
  return c;
};
const shown = async (p: PullRequest): Promise<PullRequest> => {
  const sha = await run(exec, "git", ["-C", origin, "rev-parse", `refs/heads/${p.head.ref}`]);
  return { ...p, head: { ...p.head, sha }, mergeable: true };
};
const ticket = () => ({
  number: 5,
  title: "Add a",
  body: "",
  state: "open",
  html_url: "https://x/5",
  labels: world.labels.map((name) => ({ name })),
});
const none = () => Promise.resolve(undefined);
const empty = () => Promise.resolve([]);

const hosts = {
  tracker: {
    kind: "github",
    name: "o/r",
    ticketName: (n: number) => `#${String(n)}`,
    branchKey: String,
    closingLine: () => "Closes #5",
    getIssue: () => Promise.resolve(ticket()),
    listComments: () => Promise.resolve([...world.comments]),
    history: () =>
      Promise.resolve({
        released: world.released.map((at) => ({ at, by: "ada", canWrite: true })),
        written: [],
      }),
    issuesWithLabel: (label: string, state = "open") =>
      Promise.resolve(state === "open" && world.labels.includes(label) ? [ticket()] : []),
    ensureLabels: none,
    setLabels: (_n: number, c: LabelChange) =>
      event("setLabels", () => {
        world.labels = [
          ...new Set(world.labels.filter((l) => !c.remove?.includes(l)).concat(c.add ?? [])),
        ];
        save();
      }),
    addComment: (_n: number, body: string) =>
      event("addComment", () => comment(world.comments, body)),
    status: none,
    parentIssue: none,
    subIssues: empty,
    blockedBy: empty,
  },
  forge: {
    kind: "github",
    path: "o/r",
    cloneUrl: origin,
    fileUrl: () => "",
    pullCi: empty,
    branchCi: empty,
    openPulls: () => Promise.all(world.pulls.map(shown)),
    closedPulls: empty,
    getPull: () => Promise.all(world.pulls.map(shown)).then((all) => all[0]),
    conversation: () =>
      Promise.resolve({ comments: [...world.onPull], reviews: [], lineComments: [] }),
    createPull: (p: NewPull) =>
      event("createPull", () => {
        const pull: PullRequest = {
          number: 8 + world.pulls.length,
          html_url: "https://x/pull/8",
          title: p.title,
          body: p.body,
          draft: p.draft,
          created_at: new Date().toISOString(),
          head: { ref: p.head, sha: "" },
          base: { ref: p.base, sha: "" },
        };
        world.pulls.push(pull);
        save();
        return pull;
      }),
    setPullBody: (_n: number, body: string) =>
      event("setPullBody", () => {
        if (world.pulls[0]) world.pulls[0].body = body;
        save();
      }),
    labelPull: none,
    commentOnPull: (_n: number, body: string) =>
      event("commentOnPull", () => comment(world.onPull, body)),
  },
} as unknown as Hosts;

// Each review wants a second line, which takes a fix round.
const review = `v=changes; [ "$(wc -l < /workspace/a.txt)" -ge 2 ] && v=approve
  printf 'VERDICT: %s\\n## Evidence\\n- a.txt:1, test t\\n' $v > /ash/out/review-$ASH_ROLE.md`;
const script = `grep -q 'You are taking over work' $ASH_PROMPT && echo $ASH_ROLE >> ${dir}/new-sessions
case $ASH_ROLE in
  plan) printf '## Digest\\nx\\n## Detail\\ny\\n' > /ash/out/plan.md ;;
  build) echo built >> a.txt; echo Added a > /ash/out/summary.md; echo Done > /ash/out/reply.md ;;
  fix) echo fixed >> a.txt ;;
  *_review) ${review} ;;
esac`;

const log = (line: string): void => {
  appendFileSync(join(dir, "log"), `${line}\n`);
};
const store = new Store(join(dir, "home", "ash.db"));
const daemon = new Daemon({
  store,
  projects: [hosts],
  maxRuns: 1,
  log,
  runTicket: (ref, project, _onUsage, attempt) =>
    runTicket(project, execFn, ref, {
      ...attempt,
      home: join(dir, "home"),
      publish: true,
      env: {},
      agentOverride: { provider: "script", script },
      log,
    }),
});
daemon.recover();
do {
  await daemon.poll();
  await daemon.idle();
} while (store.active().length || world.labels.includes("ash:go"));
store.close();
