import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { GitHubHost } from "../github/host.js";
import { refreshEpicTree } from "../hosts/epic.js";
import { repoPath, type GitHub, type RepoRef } from "../github/client.js";
import { blockedBy, ensureLabels, LABELS, subIssues, type Issue } from "../github/issues.js";
import type { Tree } from "../tree/graph.js";
import { exec, run } from "../util/exec.js";
import { creationOrder, type Scenario } from "./scenario.js";

/** A repository must carry this GitHub topic before Ash will reset it. */
export const SANDBOX_TOPIC = "ash-sandbox";

interface PullRequest {
  number: number;
}
interface Ref {
  ref: string;
  object: { sha: string; type: string };
}

export interface ResetResult {
  closedPulls: number;
  deletedBranches: string[];
  closedIssues: number;
  baselineSha: string;
  epicNumber: number;
  tree: Tree;
}

export type Log = (line: string) => void;

/**
 * Puts the sandbox back to its starting point: no pull requests, only `main`,
 * `main` at the scenario's own code, and a fresh epic with its ticket tree.
 */
export async function resetSandbox(
  gh: GitHub,
  repo: RepoRef,
  scenario: Scenario,
  log: Log = () => undefined,
): Promise<ResetResult> {
  await assertSandbox(gh, repo);
  const code = await resetCode(gh, repo, scenario, log);
  const tickets = await resetTickets(gh, repo, scenario, log);
  return { ...code, ...tickets };
}

/** Closes pull requests, resets main to the scenario's code and deletes every other branch. */
export async function resetCode(
  gh: GitHub,
  repo: RepoRef,
  scenario: Scenario,
  log: Log = () => undefined,
): Promise<Pick<ResetResult, "closedPulls" | "deletedBranches" | "baselineSha">> {
  const base = repoPath(repo);

  // First, so that a scenario that can't be set up changes nothing.
  const baselineSha = await startOf(gh, repo, scenario);
  const pulls = await gh.list<PullRequest>(`${base}/pulls?state=open`);
  for (const p of pulls) {
    await gh.request("PATCH", `${base}/pulls/${String(p.number)}`, { state: "closed" });
  }
  log(`Closed ${String(pulls.length)} open pull requests`);

  await gh.request("PATCH", `${base}/git/refs/heads/main`, { sha: baselineSha, force: true });
  log(`Reset main to ${startName(scenario)} (${baselineSha.slice(0, 7)})`);

  const heads = await gh.list<Ref>(`${base}/git/matching-refs/heads/`);
  const deletedBranches: string[] = [];
  for (const h of heads) {
    const name = h.ref.replace(/^refs\/heads\//, "");
    if (name === "main") continue;
    await gh.request("DELETE", `${base}/git/refs/heads/${encodeURIComponent(name)}`);
    deletedBranches.push(name);
  }
  log(`Deleted ${String(deletedBranches.length)} branches`);
  return { closedPulls: pulls.length, deletedBranches, baselineSha };
}

/** Closes every open issue and recreates the scenario's epic and ticket tree. */
export async function resetTickets(
  gh: GitHub,
  repo: RepoRef,
  scenario: Scenario,
  log: Log = () => undefined,
): Promise<Pick<ResetResult, "closedIssues" | "epicNumber" | "tree">> {
  const base = repoPath(repo);
  const open = (await gh.list<Issue>(`${base}/issues?state=open`)).filter((i) => !i.pull_request);
  for (const i of open) {
    await gh.request("PATCH", `${base}/issues/${String(i.number)}`, {
      state: "closed",
      state_reason: "not_planned",
    });
  }
  log(`Closed ${String(open.length)} open issues`);

  await ensureLabels(gh, repo);

  const epic = await gh.request<Issue>("POST", `${base}/issues`, {
    title: scenario.epic.title,
    body: scenario.epic.body,
    labels: [LABELS.epic, LABELS.sandbox],
  });
  log(`Created epic #${String(epic.number)}`);

  const created = new Map<string, Issue>();
  for (const t of creationOrder(scenario)) {
    const issue = await gh.request<Issue>("POST", `${base}/issues`, {
      title: t.title,
      body: t.body,
      labels: [LABELS.sandbox],
    });
    created.set(t.key, issue);
    await gh.request("POST", `${base}/issues/${String(epic.number)}/sub_issues`, {
      sub_issue_id: issue.id,
    });
    for (const b of t.blocked_by) {
      const blocker = created.get(b);
      if (!blocker) throw new Error(`blocker ${b} of ${t.key} was not created first`);
      await gh.request("POST", `${base}/issues/${String(issue.number)}/dependencies/blocked_by`, {
        issue_id: blocker.id,
      });
    }
    log(`Created #${String(issue.number)} ${t.title}`);
  }

  const tree = await refreshEpicTree(new GitHubHost(gh, repo), epic.number);
  log(`Drew the dependency tree on epic #${String(epic.number)}`);

  return { closedIssues: open.length, epicNumber: epic.number, tree };
}

/** Refuses to touch a repository that is not marked as a sandbox. */
export async function assertSandbox(gh: GitHub, repo: RepoRef): Promise<void> {
  const { names } = await gh.get<{ names: string[] }>(`${repoPath(repo)}/topics`);
  if (!names.includes(SANDBOX_TOPIC)) {
    throw new Error(
      `${repo.owner}/${repo.name} does not have the "${SANDBOX_TOPIC}" topic, so Ash will not reset it. ` +
        `Add the topic on GitHub if this really is a throwaway sandbox.`,
    );
  }
}

const startName = (s: Scenario): string => s.baseline ?? "the scenario's files";

/** The commit a scenario starts from: its tag, or one made of its files. */
function startOf(gh: GitHub, repo: RepoRef, scenario: Scenario): Promise<string> {
  const { baseline, files } = scenario;
  if (files !== undefined) return commitFiles(gh, repo, files);
  if (baseline !== undefined) return resolveTag(gh, repo, baseline);
  throw new Error("the scenario names no code to start from");
}

/** Who and when is always the same, so the same files always make the same commit. */
const SCENARIO_AUTHOR = {
  name: "Ash sandbox",
  email: "sandbox@ash.invalid",
  date: "2027-01-01T00:00:00Z",
};

/** Puts a folder's files in the repository as one commit without a history, on no branch yet. */
async function commitFiles(gh: GitHub, repo: RepoRef, dir: string): Promise<string> {
  // What git ignores, such as installed packages, isn't the scenario's.
  const listed = await run(exec, "git", [
    "-C",
    dir,
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
  ]);
  const paths = [...new Set(listed.split("\0").filter(Boolean))].sort();
  if (!paths.length) throw new Error(`${dir} has no files to start from`);
  const entries = await Promise.all(
    paths.map(async (path) => {
      const file = join(dir, path);
      const executable = ((await stat(file)).mode & 0o100) !== 0;
      return {
        path,
        mode: executable ? "100755" : "100644",
        type: "blob",
        content: await readFile(file, "utf8"),
      };
    }),
  );
  const base = repoPath(repo);
  const tree = await gh.request<{ sha: string }>("POST", `${base}/git/trees`, { tree: entries });
  const commit = await gh.request<{ sha: string }>("POST", `${base}/git/commits`, {
    message: "Start the rehearsal",
    tree: tree.sha,
    parents: [],
    author: SCENARIO_AUTHOR,
    committer: SCENARIO_AUTHOR,
  });
  return commit.sha;
}

async function resolveTag(gh: GitHub, repo: RepoRef, tag: string): Promise<string> {
  const ref = await gh.get<Ref>(`${repoPath(repo)}/git/ref/tags/${encodeURIComponent(tag)}`);
  if (ref.object.type === "commit") return ref.object.sha;
  const annotated = await gh.get<{ object: { sha: string } }>(
    `${repoPath(repo)}/git/tags/${ref.object.sha}`,
  );
  return annotated.object.sha;
}

export interface Problem {
  readonly what: string;
}

/**
 * Checks the sandbox is exactly at its starting point. Returns what is wrong,
 * or an empty list when the reset worked.
 */
export async function verifySandbox(
  gh: GitHub,
  repo: RepoRef,
  scenario: Scenario,
  epicNumber: number,
): Promise<Problem[]> {
  return [
    ...(await verifyCode(gh, repo, scenario)),
    ...(await verifyTickets(gh, repo, scenario, epicNumber)),
  ];
}

export async function verifyCode(
  gh: GitHub,
  repo: RepoRef,
  scenario: Scenario,
): Promise<Problem[]> {
  const base = repoPath(repo);
  const problems: Problem[] = [];
  const problem = (what: string): void => {
    problems.push({ what });
  };

  const pulls = await gh.list<PullRequest>(`${base}/pulls?state=open`);
  if (pulls.length) problem(`${String(pulls.length)} pull requests are still open`);

  const heads = (await gh.list<Ref>(`${base}/git/matching-refs/heads/`)).map((h) =>
    h.ref.replace(/^refs\/heads\//, ""),
  );
  if (heads.join(",") !== "main") problem(`branches are [${heads.join(", ")}], not just main`);

  const baselineSha = await startOf(gh, repo, scenario);
  const main = await gh.get<Ref>(`${base}/git/ref/heads/main`);
  if (main.object.sha !== baselineSha) problem(`main is not at ${startName(scenario)}`);
  return problems;
}

export async function verifyTickets(
  gh: GitHub,
  repo: RepoRef,
  scenario: Scenario,
  epicNumber: number,
): Promise<Problem[]> {
  const base = repoPath(repo);
  const problems: Problem[] = [];
  const problem = (what: string): void => {
    problems.push({ what });
  };

  const open = (await gh.list<Issue>(`${base}/issues?state=open`)).filter((i) => !i.pull_request);
  if (open.length !== scenario.tickets.length + 1) {
    problem(
      `${String(open.length)} issues are open, expected ${String(scenario.tickets.length + 1)}`,
    );
  }

  const children = await subIssues(gh, repo, epicNumber);
  const byTitle = new Map(children.map((c) => [c.title, c]));
  const keyByNumber = new Map<number, string>();
  for (const t of scenario.tickets) {
    const issue = byTitle.get(t.title);
    if (!issue) problem(`epic has no sub-issue "${t.title}"`);
    else keyByNumber.set(issue.number, t.key);
  }
  for (const t of scenario.tickets) {
    const issue = byTitle.get(t.title);
    if (!issue) continue;
    const actual = (await blockedBy(gh, repo, issue.number))
      .map((b) => keyByNumber.get(b.number) ?? `#${String(b.number)}`)
      .sort();
    const expected = [...t.blocked_by].sort();
    if (actual.join(",") !== expected.join(",")) {
      problem(
        `"${t.title}" is blocked by [${actual.join(", ")}], expected [${expected.join(", ")}]`,
      );
    }
  }
  return problems;
}
