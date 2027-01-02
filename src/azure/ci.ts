import type { CiJob } from "../hosts/ci.js";
import type { PullRequest } from "../hosts/types.js";
import { AzureError, type AzureDevOps } from "./client.js";

interface Build {
  id: number;
  status: string;
  result?: string;
  reason?: string;
  sourceBranch: string;
  /** For a pull request's build, the commit that merges it into its target. */
  sourceVersion: string;
  definition: { id: number; name: string };
  triggerInfo?: Record<string, string>;
  validationResults?: { result: string; message: string }[];
}

interface TimelineRecord {
  id: string;
  parentId?: string | null;
  type: string;
  name: string;
  result?: string | null;
  order?: number | null;
  log?: { id: number } | null;
}

/** What another service said about a commit or a pull request. Azure Pipelines says it of commits too. */
interface Status {
  id: number;
  state: string;
  description?: string | null;
  context: { name: string; genre?: string | null };
  targetUrl?: string | null;
  creationDate: string;
  iterationId?: number;
}

interface Iteration {
  id: number;
  createdDate: string;
  sourceRefCommit?: { commitId: string } | null;
}

/** Where the code is, for each question about its builds. */
export interface BuildsOf {
  api: AzureDevOps;
  /** The path of the repository in the API. */
  repo: string;
  /** The project in an address. */
  project: string;
  /** The web address of the project. */
  web: string;
  /** The repository's id. */
  id: () => Promise<string>;
}

/** The latest builds of a branch, one for each pipeline. */
async function buildsOn(
  at: BuildsOf,
  ref: string,
  count: (b: Build) => boolean | Promise<boolean>,
): Promise<Build[]> {
  const query = new URLSearchParams({
    repositoryId: await at.id(),
    repositoryType: "TfsGit",
    branchName: ref,
    queryOrder: "queueTimeDescending",
    $top: "100",
  });
  let all: Build[];
  try {
    all = await at.api.list<Build>(`/${at.project}/_apis/build/builds?${query.toString()}`);
  } catch (err) {
    if (!(err instanceof AzureError && [401, 403].includes(err.status))) throw err;
    throw new AzureError(
      403,
      "Azure DevOps won't say what the project's pipelines did. Give Ash's token the Build (Read) scope",
    );
  }
  const latest = new Map<number, Build>();
  for (const b of all)
    if (!latest.has(b.definition.id) && (await count(b))) latest.set(b.definition.id, b);
  return [...latest.values()];
}

/** The jobs of a build that failed, or the build as a whole. */
async function jobsOf(at: BuildsOf, b: Build): Promise<CiJob[]> {
  const url = `${at.web}/_build/results?buildId=${String(b.id)}`;
  const whole: CiJob = {
    name: "build",
    group: b.definition.name,
    state: b.status !== "completed" ? "running" : b.result === "failed" ? "failed" : "passed",
    url,
  };
  if (whole.state !== "failed") return [whole];
  const path = `/${at.project}/_apis/build/builds/${String(b.id)}`;
  // A build that couldn't start has no timeline.
  const records =
    (await at.api.get<{ records?: TimelineRecord[] } | undefined>(`${path}/timeline`))?.records ??
    [];
  const stages = records.filter((r) => r.type === "Stage");
  const byId = new Map(records.map((r) => [r.id, r]));
  const stageOf = (r: TimelineRecord): string | undefined => {
    let up: TimelineRecord | undefined = r;
    while (up && up.type !== "Stage") up = byId.get(up.parentId ?? "");
    return up?.name;
  };
  const read = async (ids: readonly number[]): Promise<string> => {
    const logs: string[] = [];
    for (const id of ids) logs.push(await at.api.text(`${path}/logs/${String(id)}`));
    return logs.join("\n");
  };
  const named = (r: TimelineRecord): CiJob => {
    const stage = stages.length > 1 ? stageOf(r) : undefined;
    // A job that ran out of time counts as stopped, while the phase it is in failed.
    const late = r.result === "canceled" && byId.get(r.parentId ?? "")?.result === "failed";
    const failed = r.result === "failed" || late;
    const steps = records
      .filter((t) => t.type === "Task" && t.parentId === r.id && t.result === r.result && t.log)
      .sort((x, y) => (x.order ?? 0) - (y.order ?? 0));
    const ids = (steps.length ? steps : [r]).flatMap((t) => (t.log ? [t.log.id] : []));
    return {
      name: stage ? `${stage} / ${r.name}` : r.name,
      group: b.definition.name,
      state: failed ? "failed" : "passed",
      url,
      ...(failed && ids.length ? { log: () => read(ids) } : {}),
    };
  };
  const jobs = records.filter((r) => r.type === "Job").map(named);
  if (jobs.some((j) => j.state === "failed")) return jobs;
  // Such as one whose jobs never started.
  const phases = records.filter((r) => r.type === "Phase" && r.result === "failed").map(named);
  if (phases.length) return [...jobs, ...phases];
  const wrong = (b.validationResults ?? []).filter((v) => v.result === "error");
  const said = wrong.map((v) => v.message).join("\n");
  return [...jobs, { ...whole, ...(said ? { log: () => Promise.resolve(said) } : {}) }];
}

/** The last thing each service said, without what its builds say already. */
function statusJobs(all: readonly Status[], builds: readonly Build[]): CiJob[] {
  const latest = new Map<string, Status>();
  for (const s of [...all].sort((a, b) => a.id - b.id))
    latest.set(`${s.context.genre ?? ""}/${s.context.name}`, s);
  const ours = new Set(builds.map((b) => String(b.id)));
  return [...latest.values()].flatMap((s): CiJob[] => {
    const build = /(?:[?&]buildId=|\/Build\/Build\/)(\d+)/i.exec(s.targetUrl ?? "")?.[1];
    if (build && ours.has(build)) return [];
    const state =
      s.state === "pending" ? "running" : /^(failed|error)$/.test(s.state) ? "failed" : "passed";
    const said = s.description;
    return [
      {
        name: s.context.name,
        ...(s.context.genre ? { group: s.context.genre } : {}),
        state,
        url: s.targetUrl ?? "",
        ...(state === "failed" && said ? { log: () => Promise.resolve(said) } : {}),
      },
    ];
  });
}

async function jobsFrom(
  at: BuildsOf,
  builds: readonly Build[],
  statuses: readonly Status[],
): Promise<CiJob[]> {
  const jobs: CiJob[] = [];
  for (const b of builds) jobs.push(...(await jobsOf(at, b)));
  return [...jobs, ...statusJobs(statuses, builds)];
}

const commitStatuses = (at: BuildsOf, sha: string): Promise<Status[]> =>
  at.api.list<Status>(`${at.repo}/commits/${sha}/statuses?latestOnly=true`);

/** What services said about a pull request since its latest push. */
async function pullStatuses(at: BuildsOf, pull: PullRequest): Promise<Status[]> {
  const path = `${at.repo}/pullrequests/${String(pull.number)}`;
  const all = await at.api.list<Status>(`${path}/statuses`);
  if (!all.length) return [];
  const pushes = await at.api.list<Iteration>(`${path}/iterations`);
  const now = pushes.findLast((i) => i.sourceRefCommit?.commitId === pull.head.sha);
  if (!now) return [];
  return all.filter((s) =>
    s.iterationId
      ? s.iterationId === now.id
      : Date.parse(s.creationDate) >= Date.parse(now.createdDate),
  );
}

/** What ran for a pull request's latest commit: its own builds, and those of its branch. */
export async function pullJobs(at: BuildsOf, pull: PullRequest): Promise<CiJob[]> {
  const { sha, ref } = pull.head;
  const merges = async (commit: string): Promise<boolean> => {
    try {
      const { parents } = await at.api.get<{ parents?: string[] }>(`${at.repo}/commits/${commit}`);
      return parents?.includes(sha) ?? false;
    } catch (err) {
      // Azure DevOps merges again after each push, and may not keep the commit it made before.
      if (err instanceof AzureError && err.status === 404) return false;
      throw err;
    }
  };
  const builds = [
    ...(await buildsOn(at, `refs/pull/${String(pull.number)}/merge`, (b) => {
      const from = b.triggerInfo?.["pr.sourceSha"];
      return from ? from === sha : b.sourceVersion === sha || merges(b.sourceVersion);
    })),
    ...(await buildsOn(at, `refs/heads/${ref}`, (b) => b.sourceVersion === sha)),
  ];
  const statuses = [...(await commitStatuses(at, sha)), ...(await pullStatuses(at, pull))];
  return jobsFrom(at, builds, statuses);
}

/** What ran last for a branch: a pipeline may skip a commit that changes nothing it is for. */
export async function branchJobs(
  at: BuildsOf,
  branch: string,
  tip: string | undefined,
): Promise<CiJob[]> {
  const builds = await buildsOn(at, `refs/heads/${branch}`, () => true);
  return jobsFrom(at, builds, tip ? await commitStatuses(at, tip) : []);
}
