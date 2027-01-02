import type { CiJob } from "../hosts/ci.js";
import type { PullRequest } from "../hosts/types.js";
import type { GitLab } from "./host.js";

interface Pipeline {
  id: number;
  sha: string;
  status: string;
  source?: string;
  web_url: string;
  yaml_errors?: string | null;
}

interface Job {
  id: number;
  name: string;
  status: string;
  allow_failure: boolean;
  web_url: string;
}

interface Bridge extends Job {
  downstream_pipeline?: { id: number; project_id: number; web_url: string } | null;
}

const RUNNING = [
  "created",
  "waiting_for_resource",
  "waiting_for_callback",
  "preparing",
  "pending",
  "running",
];

const stateOf = (j: { status: string; allow_failure?: boolean }): CiJob["state"] =>
  RUNNING.includes(j.status)
    ? "running"
    : j.status === "failed" && !j.allow_failure
      ? "failed"
      : "passed";

/** The jobs of a pipeline, each at its latest try. */
async function jobsIn(
  gl: GitLab,
  project: string,
  pipeline: number,
  group?: string,
): Promise<CiJob[]> {
  const jobs = await gl.list<Job>(`${project}/pipelines/${String(pipeline)}/jobs`);
  return jobs.map((j) => {
    const state = stateOf(j);
    return {
      name: j.name,
      ...(group ? { group } : {}),
      state,
      url: j.web_url,
      ...(state === "failed"
        ? { log: () => gl.text(`${project}/jobs/${String(j.id)}/trace`) }
        : {}),
    };
  });
}

async function pipelineJobs(gl: GitLab, project: string, p: Pipeline): Promise<CiJob[]> {
  const jobs = await jobsIn(gl, project, p.id);
  const state = stateOf(p);
  if (state === "passed" || jobs.some((j) => j.state === state)) return jobs;
  const whole: CiJob = { name: "pipeline", state, url: p.web_url };
  if (state === "running") return [...jobs, whole];
  // None of its own jobs failed: a pipeline that it started did, or it couldn't start at all.
  const bridges = await gl.list<Bridge>(`${project}/pipelines/${String(p.id)}/bridges`);
  for (const b of bridges) {
    if (stateOf(b) !== "failed") continue;
    const down = b.downstream_pipeline;
    const inside = down
      ? await jobsIn(gl, `/projects/${String(down.project_id)}`, down.id, b.name)
      : [];
    const failed = inside.filter((j) => j.state === "failed");
    jobs.push(
      ...(failed.length ? failed : [{ name: b.name, state, url: down?.web_url ?? p.web_url }]),
    );
  }
  if (jobs.some((j) => j.state === "failed")) return jobs;
  const errors = p.yaml_errors;
  return [...jobs, { ...whole, ...(errors ? { log: () => Promise.resolve(errors) } : {}) }];
}

/** The latest pipeline for a merge request, if it ran on the merge request's latest commit. */
export async function pullJobs(gl: GitLab, project: string, pull: PullRequest): Promise<CiJob[]> {
  const mr = await gl.get<{ head_pipeline?: Pipeline | null }>(
    `${project}/merge_requests/${String(pull.number)}`,
  );
  const p = mr.head_pipeline;
  if (!p) return [];
  if (p.sha !== pull.head.sha) {
    // A pipeline can also run on the result of merging that commit into the target.
    const commit = await gl.get<{ parent_ids?: string[] }>(
      `${project}/repository/commits/${p.sha}`,
    );
    if (!commit.parent_ids?.includes(pull.head.sha)) return [];
  }
  return pipelineJobs(gl, project, p);
}

/** The latest pipeline that a push to a branch started, or else its latest of any kind. */
export async function branchJobs(gl: GitLab, project: string, branch: string): Promise<CiJob[]> {
  const all = await gl.get<Pipeline[]>(
    `${project}/pipelines?ref=${encodeURIComponent(branch)}&per_page=50`,
  );
  const p = all.find((x) => x.source === "push") ?? all[0];
  return p ? pipelineJobs(gl, project, p) : [];
}
