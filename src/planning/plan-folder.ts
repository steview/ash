/**
 * A plan as files people can read, edit and share. Tickets are in the format
 * of Backlog.md (https://github.com/MrLesk/Backlog.md), one Markdown file each,
 * plus one field of Ash's own: `repo`. Ash reads and writes the files itself.
 *
 *   digest.md                      a summary for people
 *   brief.md                       what was asked for
 *   catalog-info.yaml              the repositories
 *   backlog/config.yml
 *   backlog/docs/doc-1 - …         the epic: what it is, and the shared design
 *   backlog/tasks/task-1 - …       the tickets
 */

import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isMap, parse, parseDocument, stringify } from "yaml";
import { rounds, summarise, validate, type Tree } from "../tree/graph.js";
import { readInside, writeInside } from "../util/files.js";
import { oneLine, plain } from "./text.js";

export interface PlannedTicket {
  /** Such as `TASK-2`. */
  id: string;
  title: string;
  /** The project its code is in, such as `acme/shop-web` or `gitlab:acme/shop`. */
  repo: string;
  /** Ids of the tickets that must be done first. */
  dependencies: string[];
  /** Everything but the title and the acceptance criteria, as Markdown. */
  description: string;
  criteria: string[];
  references: string[];
  /** The address of the ticket made from it, once there is one. */
  ticket?: string;
  /** The file's own fields, so that ones Ash doesn't use survive. */
  fields?: Record<string, unknown>;
  /** The file it came from, in the plan's folder. */
  file?: string;
}

export interface Plan {
  title: string;
  /** The epic's text: what it is for, the shared design and criteria that cross repositories. */
  epic: string;
  /** A short summary for the person who decides. */
  digest: string;
  tickets: PlannedTicket[];
  /** The address of the epic made from it, once there is one. */
  ticket?: string;
  /** The file the epic's text came from, in the plan's folder. */
  file?: string;
}

/** Stands for the epic among a plan's tickets. */
export const EPIC = "epic";

const TASKS = "backlog/tasks";
const DOCS = "backlog/docs";
const EPIC_DOC = "doc-1 - Shared design.md";

const FRONT = /^\uFEFF?---[^\S\n]*\n([\s\S]*?)\n---[^\S\n]*(?:\n|$)/;

/** Splits a Markdown file into its front matter's fields and the rest. */
export function frontMatter(text: string): { fields: Record<string, unknown>; body: string } {
  const m = FRONT.exec(text.replace(/\r\n/g, "\n"));
  if (!m) return { fields: {}, body: text };
  const doc = parseDocument(m[1] ?? "");
  if (doc.errors[0]) throw new Error(doc.errors[0].message.split("\n")[0]);
  const fields: unknown = isMap(doc.contents) ? doc.toJS() : {};
  return {
    fields: fields as Record<string, unknown>,
    body: text.replace(/\r\n/g, "\n").slice(m[0].length),
  };
}

/** The markers Backlog.md puts around the sections it manages. */
export const BACKLOG_MARKER =
  /^[^\S\n]*<!-- (?:SECTION:[A-Z_]+|AC|DOD):(?:BEGIN|END) -->[^\S\n]*\n?/gm;
const CRITERIA_HEADING = /^##[^\S\n]+Acceptance Criteria[^\S\n]*$/im;

/** Takes the acceptance criteria out of a ticket's text. A criterion's further lines join its first. */
export function splitCriteria(body: string): { description: string; criteria: string[] } {
  const text = body.replace(BACKLOG_MARKER, "");
  const at = CRITERIA_HEADING.exec(text);
  if (!at) return { description: withoutHeading(text), criteria: [] };
  const after = text.slice(at.index + at[0].length);
  const end = /^##?[^\S\n]/m.exec(after)?.index ?? after.length;
  const criteria: string[] = [];
  for (const line of after.slice(0, end).split("\n")) {
    const item = /^(?:[-*]|\d+[.)])\s+(?:\[[ xX]\]\s*)?(?:#\d+\s+)?(.+)$/.exec(line);
    if (item?.[1]) criteria.push(item[1].trim());
    else if (line.trim() && criteria.length) {
      const more = line.trim().replace(/^[-*]\s+/, "");
      criteria.push(`${criteria.pop() ?? ""} ${more}`);
    }
  }
  return { description: withoutHeading(text.slice(0, at.index) + after.slice(end)), criteria };
}

/** A description needs no heading of its own unless other sections follow it. */
const withoutHeading = (text: string): string =>
  text
    .trim()
    .replace(/^##[^\S\n]+Description[^\S\n]*\n+/i, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

const texts = (v: unknown): string[] =>
  (Array.isArray(v) ? v : v === undefined || v === null || v === "" ? [] : [v]).map((x) =>
    typeof x === "object" ? JSON.stringify(x) : String(x),
  );
const text = (v: unknown): string => texts(v)[0]?.trim() ?? "";

/** `TASK-2` from `2`, `task-2` or `TASK-2`. Other prefixes stay, in capitals. */
const ticketId = (raw: string): string =>
  /^\d+$/.test(raw.trim()) ? `TASK-${raw.trim()}` : raw.trim().toUpperCase();

/** Reads one ticket's file. */
export function parseTicketFile(source: string, name: string): PlannedTicket {
  const { fields, body } = frontMatter(source);
  const { description, criteria } = splitCriteria(body);
  return {
    id: ticketId(text(fields.id) || (/^(task-\d+)/i.exec(name)?.[1] ?? name.replace(/\.md$/, ""))),
    title: oneLine(text(fields.title)),
    repo: text(fields.repo),
    dependencies: texts(fields.dependencies).map(ticketId),
    description: plain(description),
    criteria: criteria.map(oneLine),
    references: texts(fields.references),
    ...(text(fields.ticket) ? { ticket: text(fields.ticket) } : {}),
    fields,
    file: `${TASKS}/${name}`,
  };
}

/** Writes one ticket's file, keeping fields it already had. */
export function renderTicketFile(t: PlannedTicket, created: string): string {
  const fields: Record<string, unknown> = {
    id: t.id,
    title: t.title,
    status: "To Do",
    assignee: [],
    created_date: created,
    labels: [],
    ...t.fields,
    dependencies: t.dependencies,
    ...(t.references.length ? { references: t.references } : {}),
    repo: t.repo,
  };
  fields.id = t.id;
  fields.title = t.title;
  return [
    "---",
    stringify(fields, { lineWidth: 0 }).trimEnd(),
    "---",
    "",
    "## Description",
    "",
    // Backlog.md shows no description without these.
    "<!-- SECTION:DESCRIPTION:BEGIN -->",
    t.description,
    "<!-- SECTION:DESCRIPTION:END -->",
    "",
    "## Acceptance Criteria",
    // Without its markers, Backlog.md shows each number twice.
    "<!-- AC:BEGIN -->",
    ...t.criteria.map((c, i) => `- [ ] #${String(i + 1)} ${c}`),
    "<!-- AC:END -->",
    "",
  ].join("\n");
}

/** Backlog.md's time format. */
export const stamp = (at: Date): string => at.toISOString().slice(0, 16).replace("T", " ");

const fileName = (t: PlannedTicket): string =>
  `${t.id.toLowerCase()} - ${
    t.title
      .replace(/[^\p{L}\p{N} _.,'()-]+/gu, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 80)
      .replace(/[. ]+$/, "") || "Ticket"
  }.md`;

/** The tickets as a tree, which knows about order and loops. */
export function planTree(plan: Pick<Plan, "title" | "tickets">): Tree {
  return {
    epic: { key: "epic", title: plan.title },
    tickets: plan.tickets.map((t) => ({
      key: t.id,
      title: t.title,
      blockedBy: t.dependencies,
      status: t.dependencies.length ? "blocked" : "ready",
    })),
  };
}

/** Writes a plan folder. Replaces the tickets and epic there; leaves anything else alone. */
export async function writePlan(
  dir: string,
  plan: Plan,
  extra: { brief: string; catalog: string; now: Date },
): Promise<void> {
  await mkdir(join(dir, TASKS), { recursive: true });
  await mkdir(join(dir, DOCS), { recursive: true });
  for (const [folder, name] of await planFiles(dir)) await rm(join(dir, folder, name));
  const created = stamp(extra.now);
  await writeFile(
    join(dir, "backlog/config.yml"),
    stringify({
      project_name: plan.title,
      statuses: ["To Do", "In Progress", "Done"],
      default_status: "To Do",
    }),
  );
  const doc = { id: "doc-1", title: "Shared design", type: "specification", created_date: created };
  await writeFile(
    join(dir, DOCS, EPIC_DOC),
    `---\n${stringify(doc).trimEnd()}\n---\n\n${plan.epic.trim()}\n`,
  );
  for (const t of plan.tickets) {
    await writeFile(join(dir, TASKS, fileName(t)), renderTicketFile(t, created));
  }
  await writeFile(join(dir, "digest.md"), `${plan.digest.trim()}\n`);
  await writeFile(join(dir, "brief.md"), `${extra.brief.trim()}\n`);
  await writeFile(join(dir, "catalog-info.yaml"), extra.catalog);
}

async function planFiles(dir: string): Promise<[folder: string, name: string][]> {
  const list = async (folder: string, what: RegExp): Promise<[string, string][]> =>
    (await readdir(join(dir, folder)).catch(() => []))
      .filter((n) => what.test(n))
      .map((n) => [folder, n]);
  return [
    ...(await list(TASKS, /^[a-z]+-\d+(\.\d+)*( - .*)?\.md$/i)),
    ...(await list(DOCS, /^doc-1 - .*\.md$/)),
  ];
}

const byNumber = (a: string, b: string): number => a.localeCompare(b, "en", { numeric: true });

/** Reads a plan folder, whoever wrote it. */
export async function readPlan(dir: string): Promise<Plan> {
  const files = await planFiles(dir);
  const tasks = files.filter(([folder]) => folder === TASKS).map(([, name]) => name);
  if (!tasks.length) throw new Error(`${dir} isn't a plan: it has no tickets in ${TASKS}`);
  const tickets: PlannedTicket[] = [];
  for (const name of tasks.sort(byNumber)) {
    const source = (await readInside(dir, `${TASKS}/${name}`)) ?? "";
    try {
      tickets.push(parseTicketFile(source, name));
    } catch (err) {
      throw new Error(`${TASKS}/${name}: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      });
    }
  }
  const doc = files.find(([folder]) => folder === DOCS)?.[1];
  const config: unknown = parse((await readInside(dir, "backlog/config.yml")) ?? "");
  const title = text((config as Record<string, unknown> | null)?.project_name);
  if (!title) throw new Error(`${dir} has no name: set project_name in backlog/config.yml`);
  const epic = frontMatter(doc ? ((await readInside(dir, `${DOCS}/${doc}`)) ?? "") : "");
  return {
    title,
    epic: epic.body.trim(),
    ...(doc ? { file: `${DOCS}/${doc}` } : {}),
    ...(text(epic.fields.ticket) ? { ticket: text(epic.fields.ticket) } : {}),
    digest: ((await readInside(dir, "digest.md")) ?? "").trim(),
    tickets,
  };
}

/** The tickets that Ash, or someone else, has started on from their files. */
export const begun = (plan: Pick<Plan, "tickets">): string[] =>
  plan.tickets
    .filter(({ fields = {} }) => {
      const status = text(fields.status);
      return (
        (status !== "" && !/^(draft|to do)$/i.test(status)) ||
        texts(fields.labels).some((l) => l.startsWith("ash:"))
      );
    })
    .map((t) => t.id);

/**
 * Notes the ticket made from a file in the file itself, and leaves the rest as
 * people wrote it. Backlog.md shows `references`; Ash reads `ticket`, because
 * people put other links in the first. An epic with no file gets one.
 */
export async function recordTicket(dir: string, file: string, url: string): Promise<void> {
  const path = file || `${DOCS}/${EPIC_DOC}`;
  const source = ((await readInside(dir, path)) ?? "").replace(/\r\n/g, "\n");
  const m = FRONT.exec(source);
  const doc = parseDocument(m?.[1] ?? "");
  const fields: unknown = doc.toJS();
  const old = texts((fields as Record<string, unknown> | null)?.references);
  if (!isMap(doc.contents)) doc.contents = doc.createNode({}) as never;
  if (!old.includes(url)) doc.set("references", [...old, url]);
  doc.set("ticket", url);
  await writeInside(
    dir,
    path,
    `---\n${doc.toString({ lineWidth: 0 }).trimEnd()}\n---\n${m ? source.slice(m[0].length) : `\n${source}`}`,
  );
}

/**
 * What stops a plan from becoming tickets, in words its author can act on.
 * `fresh` are repositories with no code yet, where one ticket has to come first.
 */
export function planProblems(
  plan: Pick<Plan, "title" | "tickets">,
  repos: readonly string[],
  fresh: readonly string[] = [],
): string[] {
  const problems: string[] = [];
  if (!plan.tickets.length) return ["there are no tickets"];
  const listed = new Set(repos.map((r) => r.toLowerCase()));
  for (const t of plan.tickets) {
    if (!t.title) problems.push(`${t.id} has no title`);
    if (!t.repo) problems.push(`${t.id} has no repo`);
    else if (!listed.has(t.repo.toLowerCase()))
      problems.push(`${t.id}'s repo is ${t.repo}, which isn't one of ${repos.join(", ")}`);
    if (!t.description) problems.push(`${t.id} has no description`);
    if (!t.criteria.length) problems.push(`${t.id} has no acceptance criteria`);
  }
  try {
    validate(planTree(plan));
  } catch (err) {
    problems.push(err instanceof Error ? err.message : String(err));
    return problems;
  }
  for (const repo of fresh) {
    const own = plan.tickets.filter((t) => t.repo.toLowerCase() === repo.toLowerCase());
    const starts = own.filter((t) => !comesAfter(plan, t, own));
    if (starts.length > 1)
      problems.push(
        `${repo} has no code yet, so one ticket must set it up and its others must depend on that: ${starts.map((t) => t.id).join(", ")} could all start first`,
      );
  }
  return problems;
}

/** Whether a ticket has to wait for another of these, directly or through others. */
function comesAfter(
  plan: Pick<Plan, "tickets">,
  ticket: PlannedTicket,
  others: readonly PlannedTicket[],
): boolean {
  const seen = new Set<string>();
  const visit = (id: string): boolean => {
    if (seen.has(id)) return false;
    seen.add(id);
    if (id !== ticket.id && others.some((o) => o.id === id)) return true;
    return (plan.tickets.find((t) => t.id === id)?.dependencies ?? []).some(visit);
  };
  return visit(ticket.id);
}

/** The part of the digest that Ash writes itself: what the tickets are, and their order. */
export function ticketList(plan: Pick<Plan, "title" | "tickets">): string {
  const tree = planTree(plan);
  const repoOf = new Map(plan.tickets.map((t) => [t.id, t.repo]));
  const { maxParallel } = summarise(tree);
  const count = plan.tickets.length;
  const repos = new Set(plan.tickets.map((t) => t.repo)).size;
  return [
    "## Tickets",
    "",
    `${String(count)} ${count === 1 ? "ticket" : "tickets"} in ${String(repos)} ${repos === 1 ? "repository" : "repositories"}. Up to ${String(maxParallel)} can be worked on at once.`,
    ...rounds(tree).flatMap((round, i) => [
      "",
      `**Round ${String(i + 1)}**`,
      "",
      ...round.map(
        (t) =>
          `- ${t.key} ${t.title} (${repoOf.get(t.key) ?? ""})${t.blockedBy.length ? `, after ${t.blockedBy.join(", ")}` : ""}`,
      ),
    ]),
  ].join("\n");
}
