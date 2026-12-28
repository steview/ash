import { readFile } from "node:fs/promises";
import {
  appBotLogin,
  appCredentialsFromEnv,
  installationPermissions,
  installationTokens,
} from "../github/app.js";
import { GitHub, parseRepo, resolveToken } from "../github/client.js";
import { connectOne } from "../hosts/connect.js";
import type { ProjectSpec } from "../hosts/resolve.js";
import type { Exec } from "../util/exec.js";
import { doctor, type DoctorReport } from "./doctor.js";

/** Signs in to whatever the project needs, then runs every check `ash doctor` makes. */
export async function diagnose(
  exec: Exec,
  env: NodeJS.ProcessEnv,
  dir: string,
  project?: ProjectSpec,
): Promise<DoctorReport> {
  const onGitHub = !project || project.forge === "github";
  const asError = (err: unknown): Error => (err instanceof Error ? err : new Error(String(err)));
  const repo = project && onGitHub ? parseRepo(project.path) : undefined;
  let gh: GitHub | Error | undefined;
  let app: { bot: string; permissions?: Record<string, string> } | undefined;
  if (onGitHub) {
    try {
      const creds = await appCredentialsFromEnv(env, (p) => readFile(p, "utf8"));
      if (creds) {
        app = { bot: await appBotLogin(creds) };
        if (repo) {
          app.permissions = await installationPermissions(creds, repo);
          gh = new GitHub(installationTokens(creds, repo));
        }
      } else {
        gh = new GitHub(await resolveToken(env));
      }
    } catch (err) {
      gh = asError(err);
    }
  }
  const hosts =
    project && (project.forge !== "github" || project.linearTeam)
      ? await connectOne(project, exec, env).then((c) => c.hosts, asError)
      : undefined;
  return doctor({
    exec,
    env,
    nodeVersion: process.versions.node,
    dir,
    ...(gh ? { gh } : {}),
    ...(hosts ? { hosts } : {}),
    ...(repo ? { repo } : {}),
    ...(app && gh && !(gh instanceof Error) ? { app } : {}),
  });
}
