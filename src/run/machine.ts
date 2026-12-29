/** What a run needs from the machine it is on: whose files, mirrors of repositories, and their settings. */

import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Forge } from "../hosts/types.js";
import { loadConfig, type Config } from "../project/config.js";
import { run, type Exec } from "../util/exec.js";

/**
 * The user the worker runs as: the host user, so files in the bind-mounted
 * folders belong to them. Never root, because agents refuse to skip
 * permission prompts as root; a root host gets 1000 and the folders are handed over.
 */
export function workerUser(): { uid: string; gid: string; handOver: boolean } {
  const uid = process.getuid?.() ?? 1000;
  const gid = process.getgid?.() ?? 1000;
  if (uid === 0) return { uid: "1000", gid: "1000", handOver: true };
  return { uid: String(uid), gid: String(gid), handOver: false };
}

/** Keeps a bare mirror of the repository on the host, fetched before each run. */
export async function updateMirror(
  execFn: Exec,
  ashHome: string,
  forge: Pick<Forge, "kind" | "path" | "cloneUrl">,
): Promise<string> {
  // GitHub's mirrors keep their first home, `mirrors/<owner>/<name>.git`; other forges get a folder each.
  const dir =
    forge.kind === "github" ? join(ashHome, "mirrors") : join(ashHome, "mirrors", forge.kind);
  const mirror = join(dir, `${forge.path}.git`);
  const url = forge.cloneUrl;
  const exists = (await execFn("git", ["-C", mirror, "rev-parse", "--git-dir"])).code === 0;
  if (exists) {
    await run(execFn, "git", ["-C", mirror, "fetch", "--prune", "origin"]);
  } else {
    await mkdir(join(mirror, ".."), { recursive: true });
    await run(execFn, "git", ["clone", "--mirror", url, mirror]);
  }
  return mirror;
}

/** Reads the project's config from a branch of the mirror, before the workspace exists. */
export async function configAt(
  execFn: Exec,
  mirror: string,
  scratch: string,
  ref: string,
  ashHome: string,
): Promise<Config> {
  const r = await execFn("git", ["-C", mirror, "show", `${ref}:.ash/config.yml`]);
  await mkdir(join(scratch, ".ash"), { recursive: true });
  await writeFile(join(scratch, ".ash", "config.yml"), r.code === 0 ? r.stdout : "");
  const config = await loadConfig(scratch, { ashHome });
  await rm(scratch, { recursive: true, force: true });
  return config;
}
