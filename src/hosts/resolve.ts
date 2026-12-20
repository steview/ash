/**
 * How a person names a project and its tickets on the command line.
 *
 *   owner/name                  GitHub, for code and tickets (the default)
 *   gitlab:group/name           GitLab, for code and tickets
 *   owner/name@linear:ASH       code on GitHub, tickets in Linear team ASH
 *   gitlab:group/name@linear:ASH
 *
 * A ticket adds `#<number>`: `owner/name#12`, `gitlab:group/name#12`. A
 * Linear ticket can also be named as Linear names it, `linear:ASH-12`, with
 * the code's project given separately.
 */

export type ForgeKind = "github" | "gitlab";

export interface ProjectSpec {
  forge: ForgeKind;
  /** `owner/name`, or `group/subgroup/name` on GitLab. */
  path: string;
  /** The Linear team's key, when tickets live in Linear. */
  linearTeam?: string;
}

const PATH = /^[\w.-]+(?:\/[\w.-]+)+$/;
const TEAM = /^[A-Za-z][A-Za-z0-9_]*$/;

export function parseProject(text: string): ProjectSpec {
  const [code = "", tracker] = text.split("@");
  if (text.split("@").length > 2) throw new Error(`expected one @ at most in "${text}"`);
  let forge: ForgeKind = "github";
  let path = code;
  const m = /^(github|gitlab):(.*)$/.exec(code);
  if (m?.[1] && m[2] !== undefined) {
    forge = m[1] as ForgeKind;
    path = m[2];
  }
  if (!PATH.test(path) || (forge === "github" && path.split("/").length !== 2)) {
    throw new Error(
      `expected owner/name, gitlab:group/name, or either followed by @linear:TEAM, got "${text}"`,
    );
  }
  const spec: ProjectSpec = { forge, path };
  if (tracker !== undefined) {
    const t = /^linear:(.+)$/.exec(tracker);
    if (!t?.[1] || !TEAM.test(t[1])) {
      throw new Error(`expected @linear:TEAM after the project, got "@${tracker}"`);
    }
    spec.linearTeam = t[1].toUpperCase();
  }
  return spec;
}

export function projectName(spec: ProjectSpec): string {
  const code = spec.forge === "github" ? spec.path : `gitlab:${spec.path}`;
  return spec.linearTeam ? `${code}@linear:${spec.linearTeam}` : code;
}

/**
 * A ticket from the command line. `repo` is the `--repo` option, which names
 * the code's project for a Linear ticket like `linear:ASH-12`.
 */
export function parseTicket(text: string, repo?: string): { project: ProjectSpec; number: number } {
  const linear = /^linear:([A-Za-z][A-Za-z0-9_]*)-(\d+)$/.exec(text);
  if (linear?.[1] && linear[2]) {
    if (!repo) throw new Error(`a Linear ticket needs --repo, the project its code is in`);
    const project = parseProject(repo);
    const team = linear[1].toUpperCase();
    if (project.linearTeam && project.linearTeam !== team) {
      throw new Error(`${text} is in team ${team}, but --repo names team ${project.linearTeam}`);
    }
    return { project: { ...project, linearTeam: team }, number: Number(linear[2]) };
  }
  const m = /^(.+)#(\d+)$/.exec(text);
  if (!m?.[1] || !m[2]) {
    throw new Error(
      `expected owner/name#number, gitlab:group/name#number or linear:TEAM-number, got "${text}"`,
    );
  }
  if (repo) throw new Error("--repo is only for a Linear ticket, such as linear:ASH-12");
  return { project: parseProject(m[1]), number: Number(m[2]) };
}

/** The forge path split as Ash's run names expect: owner is everything before the last slash. */
export function splitPath(path: string): { owner: string; repo: string } {
  const i = path.lastIndexOf("/");
  return { owner: path.slice(0, i), repo: path.slice(i + 1) };
}
