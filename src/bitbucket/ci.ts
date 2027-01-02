import type { CiJob } from "../hosts/ci.js";
import { HostError } from "../util/retry.js";
import type { Bitbucket } from "./host.js";

/** What Bitbucket Pipelines, or another CI service, reported about a commit. */
interface BuildStatus {
  key: string;
  name?: string | null;
  state: string;
  description?: string | null;
  url: string;
}

interface Pipeline {
  uuid: string;
  build_number: number;
}

interface Step {
  uuid: string;
  name?: string | null;
  state?: { name: string; result?: { name: string } };
}

const PIPELINES = "Bitbucket Pipelines";
const LOG_SCOPE = "read:pipeline:bitbucket";

const refused = (err: unknown): boolean => err instanceof HostError && err.status === 403;

/** The number of the pipeline a build status is about, if Bitbucket Pipelines made it. */
const numberOf = (s: BuildStatus): number | undefined => {
  const n = /^https:\/\/bitbucket\.org\/.+\/pipelines\/.*results\/(\d+)/.exec(s.url)?.[1];
  return n === undefined ? undefined : Number(n);
};

export async function commitBuilds(bb: Bitbucket, repo: string, sha: string): Promise<CiJob[]> {
  const all = await bb.list<BuildStatus>(`${repo}/commit/${sha}/statuses`);
  const jobs: CiJob[] = [];
  for (const s of all) {
    const state: CiJob["state"] =
      s.state === "INPROGRESS" ? "running" : s.state === "FAILED" ? "failed" : "passed";
    const number = numberOf(s);
    const steps =
      state === "failed" && number !== undefined ? await failedSteps(bb, repo, sha, number) : [];
    if (steps.length) {
      jobs.push(...steps.map((step) => ({ ...step, state, url: s.url })));
      continue;
    }
    const said = s.description;
    jobs.push({
      // A pipeline's own name has its number in it, which is never the same twice.
      name: number === undefined ? (s.name ?? s.key) : PIPELINES,
      state,
      url: s.url,
      ...(state === "failed" && said ? { log: () => Promise.resolve(said) } : {}),
    });
  }
  return jobs;
}

/** The steps that failed in a pipeline, or none if Ash's token can't read pipelines. */
async function failedSteps(
  bb: Bitbucket,
  repo: string,
  sha: string,
  number: number,
): Promise<Pick<CiJob, "name" | "group" | "log">[]> {
  try {
    const found = await bb.list<Pipeline>(`${repo}/pipelines?target.commit.hash=${sha}`);
    const pipeline = found.find((p) => p.build_number === number);
    if (!pipeline) return [];
    const path = `${repo}/pipelines/${encodeURIComponent(pipeline.uuid)}/steps`;
    const steps = await bb.list<Step>(path);
    return steps.flatMap((s, i) =>
      ["FAILED", "ERROR"].includes(s.state?.result?.name ?? "")
        ? [
            {
              name: s.name ?? `Step ${String(i + 1)}`,
              group: PIPELINES,
              log: () => bb.text("GET", `${path}/${encodeURIComponent(s.uuid)}/log`),
            },
          ]
        : [],
    );
  } catch (err) {
    if (refused(err)) return [];
    throw err;
  }
}

export async function branchBuilds(bb: Bitbucket, repo: string, branch: string): Promise<CiJob[]> {
  const { target } = await bb.get<{ target: { hash: string } }>(
    `${repo}/refs/branches/${encodeURIComponent(branch)}`,
  );
  return commitBuilds(bb, repo, target.hash);
}

/** Throws a reason if Ash's token can't read what Bitbucket Pipelines printed. */
export async function checkPipelines(bb: Bitbucket, repo: string): Promise<void> {
  try {
    await bb.get(`${repo}/pipelines?pagelen=1`);
  } catch (err) {
    if (!refused(err)) {
      // Pipelines is off in this repository.
      if (err instanceof HostError && err.status === 404) return;
      throw err;
    }
    throw new Error(
      `Ash can see when Bitbucket Pipelines fails, but not its logs. Give the token the ${LOG_SCOPE} scope`,
      { cause: err },
    );
  }
}
