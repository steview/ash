/**
 * How Ash names the branches it makes, and titles and describes its pull
 * requests. A project can set its own templates under `pulls` in
 * `.ash/config.yml`. A ticket's title and text come from other people, so a
 * placeholder in them stays as it is, and only a tidied title reaches a branch.
 */
import { slug } from "../naming.js";

export const DEFAULT_BRANCH = "ash/{key}-{slug}";
export const DEFAULT_TITLE = "({ticket}) {title}";
export const DEFAULT_BODY = "{closes}\n\n{summary}\n\n{screenshots}\n\n---\n\n{report}";

/** What `{type}` says for a ticket's labels, unless the project says otherwise. */
export const DEFAULT_TYPES: Readonly<Record<string, string>> = {
  bug: "fix",
  documentation: "docs",
  default: "feat",
};

/** The most characters in a title, with room for what Ash and the forge add: both allow about 255. */
const MAX_TITLE = 230;

/** The parts of a ticket that names are made from. */
export interface TicketNames {
  /** How people name it, such as `#12` or `ASH-12`. */
  ticket: string;
  /** How branches name it, such as `12` or `ash-12`. */
  key: string;
  title: string;
  labels: readonly string[];
}

export interface Conventions {
  branch: string;
  title: string;
  types: Readonly<Record<string, string>>;
}

/** Puts values in place of `{name}`, in one pass, so a placeholder inside a value stays as it is. */
const put = (template: string, values: Readonly<Record<string, string>>): string =>
  template.replace(/\{(\w+)\}/g, (whole, name: string) => values[name] ?? whole);

/** Says what is wrong with a template's placeholders, or undefined. */
function placeholderProblem(template: string, allowed: readonly string[]): string | undefined {
  const rest = template.replace(/\{(\w+)\}/g, (whole, name: string) =>
    allowed.includes(name) ? "" : whole,
  );
  const unknown = /\{\w*\}/.exec(rest)?.[0];
  const list = allowed.map((a) => `{${a}}`).join(", ");
  return unknown === undefined ? undefined : `doesn't know ${unknown}: use ${list}`;
}

const uses = (template: string, name: string): boolean => template.includes(`{${name}}`);

/** What is wrong with a branch name's template, or undefined. */
export function branchProblem(template: string): string | undefined {
  const unknown = placeholderProblem(template, ["key", "ticket", "slug", "type"]);
  if (unknown) return unknown;
  if (!uses(template, "key") && !uses(template, "ticket"))
    return "needs {key} or {ticket}, so each ticket has its own branch";
  const sample = put(template, { key: "12", ticket: "ASH-12", slug: "a-title", type: "feat" });
  const ok =
    /^[A-Za-z0-9._/-]+$/.test(sample) &&
    !sample.startsWith("-") &&
    !sample.includes("..") &&
    sample.split("/").every((p) => p && !p.startsWith(".") && !/(\.|\.lock)$/.test(p));
  return ok ? undefined : "doesn't make a branch name git can use everywhere";
}

/** What is wrong with a pull request title's template, or undefined. */
export function titleProblem(template: string): string | undefined {
  if (/[\r\n]/.test(template)) return "must be one line";
  if (!uses(template, "title")) return "needs {title}";
  return placeholderProblem(template, ["ticket", "key", "title", "type"]);
}

/** What is wrong with a description's template, or undefined. */
export function bodyProblem(template: string): string | undefined {
  for (const name of ["summary", "report"])
    if (!uses(template, name)) return `needs {${name}}, so reviewers see what Ash did and checked`;
  if (!["closes", "ticket", "url"].some((name) => uses(template, name)))
    return "needs {closes}, {ticket} or {url}, so it says which ticket it is for";
  return placeholderProblem(template, [
    "closes",
    "ticket",
    "url",
    "summary",
    "screenshots",
    "report",
  ]);
}

/** A ticket's type, from the first entry in `types` that is one of its labels. */
export function ticketType(
  types: Readonly<Record<string, string>>,
  labels: readonly string[],
): string {
  // The project's own entries come first, so they win over Ash's.
  const all = Object.entries({ ...types, ...DEFAULT_TYPES, ...types });
  const has = new Set(labels.map((l) => l.toLowerCase()));
  const found = all.find(([label]) => label !== "default" && has.has(label.toLowerCase()));
  return found?.[1] ?? types.default ?? DEFAULT_TYPES.default ?? "";
}

/** The branch Ash makes for a ticket. */
export function branchFor(c: Conventions, t: TicketNames): string {
  const title = slug(t.title);
  // A title with nothing a branch can hold leaves no stray separator behind.
  const template = title
    ? c.branch
    : c.branch
        .replace(/[-_.]\{slug\}|\{slug\}[-_.]?/g, "")
        .replace(/\/{2,}/g, "/")
        .replace(/^\/|\/$/g, "");
  return put(template, {
    key: t.key,
    ticket: t.ticket.replace("#", ""),
    slug: title,
    type: ticketType(c.types, t.labels),
  });
}

/** The title of a ticket's pull request: one line, short enough for the forge. */
export function pullTitle(c: Conventions, t: TicketNames): string {
  const fill = (title: string): string =>
    put(c.title, {
      ticket: t.ticket,
      key: t.key,
      title,
      type: ticketType(c.types, t.labels),
    });
  const title = Array.from(t.title.replace(/[\s\p{Cc}]+/gu, " ").trim());
  const room = MAX_TITLE - Array.from(fill("")).length;
  return fill(
    title.length > room
      ? `${title
          .slice(0, Math.max(room - 1, 0))
          .join("")
          .trimEnd()}…`
      : title.join(""),
  );
}

/** Fills in a description. A part that is empty this time leaves no gap. */
export function fillBody(template: string, values: Readonly<Record<string, string>>): string {
  const present = template.replace(/\{(\w+)\}\n*/g, (whole, name: string) =>
    values[name] === "" ? "" : whole,
  );
  return put(present, values).trim();
}

/** Where each code host looks for a project's own pull request template, in lower case. */
const TEMPLATE_PLACES = {
  github: [
    ".github/pull_request_template.md",
    "pull_request_template.md",
    "docs/pull_request_template.md",
    ".github/pull_request_template.txt",
    "pull_request_template.txt",
    "docs/pull_request_template.txt",
  ],
  gitlab: [".gitlab/merge_request_templates/default.md"],
  bitbucket: [".bitbucket/pull_request_template.md"],
  azure: [".azuredevops/", ".vsts/", "docs/", ""].flatMap((folder) => [
    `${folder}pull_request_template.md`,
    `${folder}pull_request_template.txt`,
  ]),
} as const;

/** The folders those places are in, for `git ls-tree`. */
export const TEMPLATE_FOLDERS = [
  ".github/",
  "docs/",
  ".gitlab/merge_request_templates/",
  ".bitbucket/",
  ".azuredevops/",
  ".vsts/",
] as const;

/** The project's own template among its files, as the forge would pick it. */
export function findTemplate(
  forge: keyof typeof TEMPLATE_PLACES,
  paths: readonly string[],
): string | undefined {
  for (const place of TEMPLATE_PLACES[forge]) {
    const found = paths.find((p) => p.toLowerCase() === place);
    if (found) return found;
  }
  return undefined;
}
