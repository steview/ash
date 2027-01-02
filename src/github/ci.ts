import type { CiJob } from "../hosts/ci.js";
import { GitHubError, repoPath, type GitHub, type RepoRef } from "./client.js";

/** A check on a commit: a GitHub Actions job, or what another app reported. */
interface CheckRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  started_at?: string | null;
  html_url: string | null;
  details_url?: string | null;
  app: { slug?: string } | null;
  output?: { title: string | null; summary: string | null; text: string | null };
}

interface WorkflowRun {
  id: number;
  name: string | null;
  workflow_id: number;
  event: string;
  created_at: string;
  conclusion: string | null;
}

interface WorkflowJob {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  html_url: string | null;
}

interface CommitStatus {
  context: string;
  state: string;
  description: string | null;
  target_url: string | null;
}

const FAILED = ["failure", "timed_out", "startup_failure"];

const stateOf = (status: string, conclusion: string | null): CiJob["state"] =>
  status !== "completed" ? "running" : FAILED.includes(conclusion ?? "") ? "failed" : "passed";

const refused = (err: unknown): boolean => err instanceof GitHubError && err.status === 403;

/** Reads every page of a list that GitHub wraps in an object. */
async function pages<T>(gh: GitHub, path: string, field: string): Promise<T[]> {
  const all: T[] = [];
  for (let page = 1; ; page += 1) {
    const sep = path.includes("?") ? "&" : "?";
    const batch =
      (await gh.get<Record<string, T[]>>(`${path}${sep}per_page=100&page=${String(page)}`))[
        field
      ] ?? [];
    all.push(...batch);
    if (batch.length < 100) return all;
  }
}

const jobLog = (gh: GitHub, repo: RepoRef, id: number) => (): Promise<string> =>
  gh.text(`${repoPath(repo)}/actions/jobs/${String(id)}/logs`);

/** The id of the workflow run a GitHub Actions check is part of. */
const runOf = (c: CheckRun): string | undefined =>
  c.app?.slug === "github-actions"
    ? /\/actions\/runs\/(\d+)/.exec(c.details_url ?? c.html_url ?? "")?.[1]
    : undefined;

/** Everything that reported on a commit, or on a branch's latest one. */
export async function commitChecks(gh: GitHub, repo: RepoRef, ref: string): Promise<CiJob[]> {
  const commit = `${repoPath(repo)}/commits/${encodeURIComponent(ref)}`;
  let checks: CiJob[];
  try {
    const runs = await pages<CheckRun>(gh, `${commit}/check-runs?filter=latest`, "check_runs");
    checks = await toJobs(gh, repo, runs);
  } catch (err) {
    if (!refused(err)) throw err;
    // Fine-grained tokens can't be allowed to read checks, but can read GitHub Actions.
    checks = await actionsJobs(gh, repo, ref);
  }
  return [...checks, ...(await statuses(gh, commit))];
}

export const branchChecks = (gh: GitHub, repo: RepoRef, branch: string): Promise<CiJob[]> =>
  commitChecks(gh, repo, `heads/${branch}`);

/** What services that use GitHub's older commit statuses reported. */
async function statuses(gh: GitHub, commit: string): Promise<CiJob[]> {
  let all: CommitStatus[];
  try {
    all = await pages<CommitStatus>(gh, `${commit}/status`, "statuses");
  } catch (err) {
    // A sign-in that may read checks but not these still tells most of it.
    if (refused(err)) return [];
    throw err;
  }
  return all.map((s) => {
    const state =
      s.state === "pending" ? "running" : s.state === "success" ? "passed" : ("failed" as const);
    const said = s.description;
    return {
      name: s.context,
      state,
      url: s.target_url ?? "",
      ...(state === "failed" && said ? { log: () => Promise.resolve(said) } : {}),
    };
  });
}

async function toJobs(gh: GitHub, repo: RepoRef, all: readonly CheckRun[]): Promise<CiJob[]> {
  const known = new Map<string, Promise<WorkflowRun | undefined>>();
  const workflowRun = (c: CheckRun): Promise<WorkflowRun | undefined> => {
    const id = runOf(c);
    if (!id) return Promise.resolve(undefined);
    const asked =
      known.get(id) ??
      gh.get<WorkflowRun>(`${repoPath(repo)}/actions/runs/${id}`).catch((err: unknown) => {
        if (refused(err)) return undefined;
        throw err;
      });
    known.set(id, asked);
    return asked;
  };
  const jobs: CiJob[] = [];
  for (const c of all) {
    let state = stateOf(c.status, c.conclusion);
    const run = state === "failed" ? await workflowRun(c) : undefined;
    if (state === "failed") {
      // The workflow passed without it, so the job is allowed to fail.
      if (run?.conclusion === "success") state = "passed";
      const later = all.filter(
        (d) =>
          d.name === c.name &&
          d.app?.slug === c.app?.slug &&
          (d.started_at ?? "") > (c.started_at ?? ""),
      );
      for (const d of later) {
        const again = await workflowRun(d);
        // The same job ran once more for this commit, such as after the pull request was reopened.
        if (again?.workflow_id === run?.workflow_id && again?.event === run?.event) {
          state = "passed";
          break;
        }
      }
    }
    const { output } = c;
    const said = [output?.title, output?.summary, output?.text].filter(Boolean).join("\n\n");
    jobs.push({
      name: c.name,
      ...(run?.name ? { group: run.name } : {}),
      state,
      url: c.html_url ?? c.details_url ?? "",
      // A GitHub Actions check has the same id as its job.
      ...(state !== "failed"
        ? {}
        : runOf(c)
          ? { log: jobLog(gh, repo, c.id) }
          : said
            ? { log: () => Promise.resolve(said) }
            : {}),
    });
  }
  return jobs;
}

/** What GitHub Actions ran for a commit, read without its checks. */
async function actionsJobs(gh: GitHub, repo: RepoRef, ref: string): Promise<CiJob[]> {
  const base = repoPath(repo);
  const branch = /^heads\/(.+)$/.exec(ref)?.[1];
  const sha = branch
    ? (await gh.get<{ sha: string }>(`${base}/commits/${encodeURIComponent(ref)}`)).sha
    : ref;
  let runs: WorkflowRun[];
  try {
    runs = await pages<WorkflowRun>(gh, `${base}/actions/runs?head_sha=${sha}`, "workflow_runs");
  } catch (err) {
    if (!refused(err)) throw err;
    throw new Error(
      `GitHub won't let Ash read the CI results of ${repo.owner}/${repo.name}. Give a fine-grained token read access to Actions and Commit statuses, or a GitHub App read access to Checks, Actions and Commit statuses`,
      { cause: err },
    );
  }
  const latest = new Map<string, WorkflowRun>();
  for (const r of [...runs].sort((a, b) => a.created_at.localeCompare(b.created_at))) {
    latest.set(`${String(r.workflow_id)} ${r.event}`, r);
  }
  const jobs: CiJob[] = [];
  for (const r of latest.values()) {
    const all = await pages<WorkflowJob>(gh, `${base}/actions/runs/${String(r.id)}/jobs`, "jobs");
    for (const j of all) {
      const state = r.conclusion === "success" ? "passed" : stateOf(j.status, j.conclusion);
      jobs.push({
        name: j.name,
        ...(r.name ? { group: r.name } : {}),
        state,
        url: j.html_url ?? "",
        ...(state === "failed" ? { log: jobLog(gh, repo, j.id) } : {}),
      });
    }
  }
  return jobs;
}

/** Throws a reason if Ash couldn't read the CI of pull requests, or the logs of what failed. */
export async function checkAccessToCi(gh: GitHub, repo: RepoRef, branch: string): Promise<void> {
  await branchChecks(gh, repo, branch);
  try {
    await gh.get(`${repoPath(repo)}/actions/runs?per_page=1`);
  } catch (err) {
    if (!refused(err)) throw err;
    throw new Error(
      `Ash can see which checks fail on ${repo.owner}/${repo.name}, but not their logs. Give its sign-in read access to Actions`,
      { cause: err },
    );
  }
}
