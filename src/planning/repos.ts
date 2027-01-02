/** The repositories a conversation is about: finding them, reading them and creating missing ones. */

import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { connectOne } from "../hosts/connect.js";
import { projectName, splitPath, type ProjectSpec } from "../hosts/resolve.js";
import type { Forge, RepoMaker } from "../hosts/types.js";
import type { Config } from "../project/config.js";
import { ConfigSchema } from "../project/config.js";
import type { Prompter } from "../project/prompter.js";
import { configAt, updateMirror } from "../run/machine.js";
import { run, type Exec } from "../util/exec.js";

/** Signs in to one repository's code host. Tests put their own here. */
export type Connect = (
  project: ProjectSpec,
) => Promise<{ forge: Pick<Forge, "kind" | "path" | "cloneUrl">; repo: RepoMaker; exec: Exec }>;

/** Planning reads code, never tickets, so it needs no sign-in to Linear or Jira. */
export const connector =
  (exec: Exec, env: NodeJS.ProcessEnv): Connect =>
  async ({ forge, path }) => {
    const c = await connectOne({ forge, path }, exec, env);
    return { forge: c.hosts.forge, repo: c.repo, exec: c.exec };
  };

/** A repository as planning found it. */
export interface Found {
  project: ProjectSpec;
  /** Its copy on this machine, or undefined if there is no such repository. */
  mirror?: string;
  /** The commit to read, or undefined if nothing has been committed yet. */
  commit?: string;
  /** Its folder in the container. */
  folder: string;
}

/** A folder for each repository: its own name, or its whole path where two share a name. */
export function foldersFor(projects: readonly ProjectSpec[]): string[] {
  // Azure DevOps allows spaces in names.
  const plain = (path: string): string => path.replace(/%[\da-f]{2}/gi, "-");
  const name = (p: ProjectSpec): string => splitPath(p.path).repo.toLowerCase();
  return projects.map((p) =>
    projects.filter((q) => name(q) === name(p)).length > 1
      ? `${p.forge}-${plain(p.path).replaceAll("/", "-")}`
      : plain(splitPath(p.path).repo),
  );
}

/**
 * Finds each repository and brings this machine's copy of it up to date.
 * `at` pins some to a branch, tag or commit, by project name.
 */
export async function findRepos(
  projects: readonly ProjectSpec[],
  connect: Connect,
  ashHome: string,
  log: (line: string) => void,
  at: ReadonlyMap<string, string> = new Map(),
): Promise<Found[]> {
  const folders = foldersFor(projects);
  const found: Found[] = [];
  for (const [i, project] of projects.entries()) {
    const folder = folders[i] ?? project.path;
    const { forge, repo, exec } = await connect(project);
    if (!(await repo.exists())) {
      found.push({ project, folder });
      continue;
    }
    log(`Reading ${projectName(project)}`);
    const mirror = await updateMirror(exec, ashHome, forge);
    const ref = at.get(projectName({ forge: project.forge, path: project.path }));
    const r = await exec("git", [
      "-C",
      mirror,
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      `${ref ?? "HEAD"}^{commit}`,
    ]);
    if (ref && r.code !== 0) throw new Error(`${projectName(project)} has no commit ${ref}`);
    found.push({ project, folder, mirror, ...(r.code === 0 ? { commit: r.stdout.trim() } : {}) });
  }
  return found;
}

/**
 * Checks the repositories out side by side. Each has only the history up to
 * its commit, so a pinned one says nothing about what came later, and none
 * says where it came from. Only for a workspace no agent has worked in.
 */
export async function checkOut(
  found: readonly Found[],
  workspace: string,
  exec: Exec,
): Promise<void> {
  for (const f of found) {
    const dir = join(workspace, f.folder);
    await mkdir(dir, { recursive: true });
    if (!f.mirror || !f.commit) continue;
    await run(exec, "git", ["init", "--quiet", dir]);
    await run(exec, "git", ["-C", dir, "fetch", "--quiet", "--no-tags", f.mirror, f.commit]);
    await run(exec, "git", ["-C", dir, "checkout", "--quiet", "--detach", f.commit]);
  }
}

/** A file in a repository, as committed, or "" if it has none. */
export async function fileIn(f: Found, path: string, exec: Exec): Promise<string> {
  if (!f.mirror || !f.commit) return "";
  const r = await exec("git", ["-C", f.mirror, "show", `${f.commit}:${path}`]);
  return r.code === 0 ? r.stdout : "";
}

/**
 * The settings to plan with: those of the first repository that has any. The
 * sandbox is always this machine's, because planning can't run in cloud
 * sessions yet.
 */
export async function planningConfig(
  found: readonly Found[],
  exec: Exec,
  ashHome: string,
  scratch: string,
  log: (line: string) => void,
): Promise<Config> {
  for (const f of found) {
    if (!f.mirror || !(await fileIn(f, ".ash/config.yml", exec))) continue;
    const config = await configAt(exec, f.mirror, scratch, f.commit ?? "HEAD", ashHome);
    if (found.length > 1) log(`Using the agent settings of ${projectName(f.project)}`);
    if (config.sandbox !== "claude-cloud" && config.sandbox !== "daytona") return config;
    const where = config.sandbox === "daytona" ? "Daytona" : "Claude cloud sessions";
    log(`Planning can't run in ${where} yet: using Docker on this machine`);
    return { ...config, sandbox: "docker" };
  }
  return ConfigSchema.parse({});
}

/** What a missing repository is for, as the person decides on it. */
export interface Wanted {
  project: ProjectSpec;
  description: string;
}

/**
 * Lists the repositories that don't exist, and offers to create each if Ash
 * seems able to. Only a person's yes creates one: with nobody to ask, Ash
 * only lists them. Returns those still missing.
 */
export async function offerRepos(
  wanted: readonly Wanted[],
  connect: Connect,
  say: (line: string) => void,
  ask: Prompter | undefined,
): Promise<Wanted[]> {
  if (!wanted.length) return [];
  const one = wanted.length === 1;
  say(one ? "This repository doesn't exist yet:" : "These repositories don't exist yet:");
  for (const w of wanted)
    say(`  ${projectName(w.project)}${w.description ? `: ${w.description}` : ""}`);
  const left: Wanted[] = [];
  const reasons = new Set<string>();
  let unasked = false;
  for (const w of wanted) {
    const { repo } = await connect(w.project);
    const why = await repo
      .whyNot()
      .catch((err: unknown) => `it couldn't find out whether it may. ${(err as Error).message}`);
    if (why) {
      reasons.add(why);
      left.push(w);
      continue;
    }
    const name = projectName({ forge: w.project.forge, path: w.project.path });
    if (!ask) {
      unasked = true;
      left.push(w);
      continue;
    }
    const choice = await ask.select(
      `Create ${name}?`,
      [
        { value: "no", label: "No, leave it to me" },
        { value: "private", label: "Yes, private" },
        { value: "public", label: "Yes, public", hint: "anyone can see it" },
      ],
      "no",
    );
    if (choice === "no") {
      left.push(w);
      continue;
    }
    try {
      const url = await repo.create({
        description: w.description,
        private: choice === "private",
      });
      say(`  created ${url}`);
    } catch (err) {
      reasons.add(err instanceof Error ? err.message : String(err));
      left.push(w);
    }
  }
  const them = left.length === 1 ? "it" : "them";
  for (const why of reasons) say(`Ash can't create ${them}: ${why}`);
  if (unasked)
    say(
      `Ash never creates a repository unasked, and nobody is here to ask: create ${them} yourself, or run this without --yes.`,
    );
  return left;
}
