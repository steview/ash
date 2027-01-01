/**
 * How a person names a project and its tickets on the command line.
 *
 *   owner/name                  GitHub, for code and tickets (the default)
 *   gitlab:group/name           GitLab, for code and tickets
 *   owner/name@linear:ASH       code on GitHub, tickets in Linear team ASH
 *   gitlab:group/name@linear:ASH
 *   owner/name@jira:ASH         code on GitHub, tickets in Jira project ASH
 *   bitbucket:space/name@jira:ASH
 *                               code on Bitbucket, which has no tickets of its own
 *
 * A ticket adds `#<number>`: `owner/name#12`, `gitlab:group/name#12`. A
 * ticket in Linear or Jira can also be named as they name it, `linear:ASH-12`
 * or `jira:ASH-12`, with the code's project given separately.
 */

export type ForgeKind = "github" | "gitlab" | "bitbucket";

/** A tracker that holds only tickets, and the team or project in it. */
export interface TicketsIn {
  kind: "linear" | "jira";
  /** The letters before its tickets' numbers, such as `ASH`. */
  key: string;
}

export interface ProjectSpec {
  forge: ForgeKind;
  /** `owner/name`, or `group/subgroup/name` on GitLab. */
  path: string;
  /** Where its tickets live, when that isn't with the code. */
  tickets?: TicketsIn;
}

const PATH = /^[\w.-]+(?:\/[\w.-]+)+$/;

/** Reads `linear:TEAM` or `jira:PROJECT`. */
export function parseTicketsIn(text: string): TicketsIn | undefined {
  const m = /^(linear|jira):([A-Za-z][A-Za-z0-9_]*)$/.exec(text);
  return m?.[1] && m[2] ? { kind: m[1] as TicketsIn["kind"], key: m[2].toUpperCase() } : undefined;
}

/** What such a tracker is called: `linear:ASH`. */
export const ticketsName = (t: TicketsIn): string => `${t.kind}:${t.key}`;

export function parseProject(text: string): ProjectSpec {
  const [code = "", tracker] = text.split("@");
  if (text.split("@").length > 2) throw new Error(`expected one @ at most in "${text}"`);
  let forge: ForgeKind = "github";
  let path = code;
  const m = /^(github|gitlab|bitbucket):(.*)$/.exec(code);
  if (m?.[1] && m[2] !== undefined) {
    forge = m[1] as ForgeKind;
    path = m[2];
  }
  if (!PATH.test(path) || (forge !== "gitlab" && path.split("/").length !== 2)) {
    throw new Error(
      `expected owner/name, gitlab:group/name or bitbucket:workspace/name, which @linear:TEAM or @jira:PROJECT can follow, got "${text}"`,
    );
  }
  const spec: ProjectSpec = { forge, path };
  if (tracker !== undefined) {
    const tickets = parseTicketsIn(tracker);
    if (!tickets) {
      throw new Error(
        `expected @linear:TEAM or @jira:PROJECT after the project, got "@${tracker}"`,
      );
    }
    spec.tickets = tickets;
  }
  return spec;
}

/** Why a project has nowhere for its tickets, or undefined if it has. */
export const whyNoTickets = (spec: ProjectSpec): string | undefined =>
  spec.forge === "bitbucket" && !spec.tickets
    ? `Bitbucket has no tickets of its own: say where they are, as ${projectName(spec)}@jira:PROJECT or @linear:TEAM`
    : undefined;

export function projectName(spec: ProjectSpec): string {
  const code = spec.forge === "github" ? spec.path : `${spec.forge}:${spec.path}`;
  return spec.tickets ? `${code}@${ticketsName(spec.tickets)}` : code;
}

/**
 * A ticket from the command line. `repo` is the `--repo` option, which names
 * the code's project for a ticket like `linear:ASH-12` or `jira:ASH-12`.
 */
export function parseTicket(text: string, repo?: string): { project: ProjectSpec; number: number } {
  const [, place = "", digits] = /^(.+)-(\d+)$/.exec(text) ?? [];
  const tickets = parseTicketsIn(place);
  if (tickets && digits) {
    const what = tickets.kind === "linear" ? "Linear" : "Jira";
    if (!repo) throw new Error(`a ${what} ticket needs --repo, the project its code is in`);
    const project = parseProject(repo);
    if (project.tickets && ticketsName(project.tickets) !== ticketsName(tickets)) {
      throw new Error(
        `${text} is in ${ticketsName(tickets)}, but --repo names ${ticketsName(project.tickets)}`,
      );
    }
    return { project: { ...project, tickets }, number: Number(digits) };
  }
  const m = /^(.+)#(\d+)$/.exec(text);
  if (!m?.[1] || !m[2]) {
    throw new Error(
      `expected owner/name#number, gitlab:group/name#number, linear:TEAM-number or jira:PROJECT-number, got "${text}"`,
    );
  }
  if (repo) throw new Error("--repo is only for a ticket in Linear or Jira, such as linear:ASH-12");
  const project = parseProject(m[1]);
  const why = whyNoTickets(project);
  if (why) throw new Error(why);
  return { project, number: Number(m[2]) };
}

/** The forge path split as Ash's run names expect: owner is everything before the last slash. */
export function splitPath(path: string): { owner: string; repo: string } {
  const i = path.lastIndexOf("/");
  return { owner: path.slice(0, i), repo: path.slice(i + 1) };
}
