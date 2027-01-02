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
 *   azure:org/project/name      Azure DevOps, for code and tickets. The name can
 *                               be left out when it is the project's
 *   owner/name@azure:org/project
 *                               code on GitHub, tickets in Azure Boards
 *   owner/name@files:plans/orders
 *                               code on GitHub, tickets in Markdown files in that
 *                               folder. `@files` alone means the folder you are in
 *
 * A ticket adds `#<number>`: `owner/name#12`, `gitlab:group/name#12`,
 * `azure:org/project/name#12`, `owner/name@azure:org/project#12`. A
 * ticket in Linear or Jira can also be named as they name it, `linear:ASH-12`
 * or `jira:ASH-12`, and one in a file by the file's path, with the code's
 * project given separately.
 */
import { homedir } from "node:os";
import { resolve } from "node:path";

import { azureProject, azureRepository } from "../azure/address.js";

export type ForgeKind = "github" | "gitlab" | "bitbucket" | "azure";

/** Where tickets are when that isn't with the code, and the team or project there. */
export interface TicketsIn {
  kind: "linear" | "jira" | "azure" | "files";
  /**
   * The letters before its tickets' numbers, such as `ASH`,
   * `organisation/project` in Azure DevOps, or the full path of the files' folder.
   */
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

/** Reads `linear:TEAM`, `jira:PROJECT`, `azure:organisation/project` or `files:folder`. */
export function parseTicketsIn(text: string): TicketsIn | undefined {
  const azure = /^azure:(.+)$/.exec(text)?.[1];
  if (azure) {
    const project = azureProject(azure);
    return project ? { kind: "azure", key: project } : undefined;
  }
  const files = /^files(?::(.*))?$/.exec(text);
  // A shell leaves ~ as it is in the middle of a word.
  if (files)
    return { kind: "files", key: resolve((files[1] ?? ".").replace(/^~(?=\/|$)/, homedir())) };
  const m = /^(linear|jira):([A-Za-z][A-Za-z0-9_]*)$/.exec(text);
  return m?.[1] && m[2] ? { kind: m[1] as TicketsIn["kind"], key: m[2].toUpperCase() } : undefined;
}

/** What such a tracker is called: `linear:ASH`. */
export const ticketsName = (t: TicketsIn): string => `${t.kind}:${t.key}`;

/**
 * The place a project's tickets are in, where several repositories can share
 * one. Undefined where each repository has tickets of its own.
 */
export function sharedPlace(spec: ProjectSpec): string | undefined {
  if (spec.tickets) return ticketsName(spec.tickets).toLowerCase();
  return spec.forge === "azure" ? `azure:${splitPath(spec.path).owner}`.toLowerCase() : undefined;
}

export function parseProject(text: string): ProjectSpec {
  const at = text.indexOf("@");
  const code = at < 0 ? text : text.slice(0, at);
  const tracker = at < 0 ? undefined : text.slice(at + 1);
  // A folder's name can have one too.
  if (tracker?.includes("@") && !tracker.startsWith("files:"))
    throw new Error(`expected one @ at most in "${text}"`);
  let forge: ForgeKind = "github";
  let path = code;
  const m = /^(github|gitlab|bitbucket|azure):(.*)$/.exec(code);
  if (m?.[1] && m[2] !== undefined) {
    forge = m[1] as ForgeKind;
    path = m[2];
  }
  if (forge === "azure") path = azureRepository(path) ?? "";
  else if (forge !== "gitlab" && path.split("/").length !== 2) path = "";
  if (forge === "azure" ? !path : !PATH.test(path)) {
    throw new Error(
      `expected owner/name, gitlab:group/name, bitbucket:workspace/name or azure:organisation/project/name, which @linear:TEAM, @jira:PROJECT, @azure:organisation/project or @files:folder can follow, got "${text}"`,
    );
  }
  const spec: ProjectSpec = { forge, path };
  if (tracker !== undefined) {
    const tickets = parseTicketsIn(tracker);
    if (!tickets) {
      throw new Error(
        `expected @linear:TEAM, @jira:PROJECT, @azure:organisation/project or @files:folder after the project, got "@${tracker}"`,
      );
    }
    spec.tickets = tickets;
  }
  return spec;
}

/** Why a project has nowhere for its tickets, or undefined if it has. */
export const whyNoTickets = (spec: ProjectSpec): string | undefined =>
  spec.forge === "bitbucket" && !spec.tickets
    ? `Bitbucket has no tickets of its own: say where they are, as ${projectName(spec)}@jira:PROJECT, @linear:TEAM or @files:folder`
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
  const file = /^(.*?)\/?backlog\/(?:tasks|completed)\/[a-z][a-z0-9_]*-(\d+)(?: - .*)?\.md$/i.exec(
    text,
  );
  const [, place = "", digits] =
    file && !text.includes("@")
      ? [text, `files:${file[1] || (text.startsWith("/") ? "/" : ".")}`, file[2]]
      : (/^((?:linear|jira):.+)-(\d+)$/.exec(text) ?? []);
  const tickets = parseTicketsIn(place);
  if (tickets && tickets.kind !== "azure" && digits) {
    const what = { linear: "a Linear ticket", jira: "a Jira ticket", files: "a ticket in a file" }[
      tickets.kind
    ];
    if (!repo) throw new Error(`${what} needs --repo, the project its code is in`);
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
      `expected owner/name#number, gitlab:group/name#number, azure:organisation/project/name#number, linear:TEAM-number, jira:PROJECT-number or a ticket's file, got "${text}"`,
    );
  }
  if (repo)
    throw new Error("--repo is only for a ticket in Linear, Jira or a file, such as linear:ASH-12");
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
