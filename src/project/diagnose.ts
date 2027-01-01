import { readFile } from "node:fs/promises";
import {
  appBotLogin,
  appCredentialsFromEnv,
  installationPermissions,
  installationTokens,
} from "../github/app.js";
import { GitHub, parseRepo, resolveToken } from "../github/client.js";
import { connectOne } from "../hosts/connect.js";
import { whyNoTickets, type ProjectSpec } from "../hosts/resolve.js";
import { matchColumns, STATES } from "../board/rules.js";
import type { BoardSettings } from "./config.js";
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
  const nowhere = project && whyNoTickets(project);
  const connected = nowhere
    ? new Error(nowhere)
    : project
      ? await connectOne(project, exec, env).catch((err: unknown) => asError(err))
      : undefined;
  const hosts =
    project && (project.forge !== "github" || project.tickets)
      ? connected instanceof Error
        ? connected
        : connected?.hosts
      : undefined;
  return doctor({
    exec,
    env,
    nodeVersion: process.versions.node,
    dir,
    ...(gh ? { gh } : {}),
    ...(hosts ? { hosts } : {}),
    ...(repo ? { repo } : {}),
    ...(connected && !(connected instanceof Error)
      ? {
          board: async (settings: BoardSettings): Promise<string> => {
            const board = await connected.board(settings.url);
            const cannot = board.whyNotFrom(connected.hosts.tracker);
            if (cannot) throw new Error(cannot);
            const { columns, readOnly } = await board.read();
            if (readOnly) throw new Error(readOnly);
            const used = matchColumns(settings.columns, columns);
            return `Project board: Ash can change ${board.name}, and uses its columns ${[...new Set(STATES.map((s) => used[s][0]))].join(", ")}`;
          },
        }
      : {}),
    ...(app && gh && !(gh instanceof Error) ? { app } : {}),
  });
}
