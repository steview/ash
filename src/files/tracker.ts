/**
 * Tickets in Markdown files on this machine, in the format of Backlog.md, which
 * `ash plan` writes too. There is no service and nobody to sign in as: whoever
 * can change the files is trusted, as with Ash's own settings.
 *
 *   <folder>/backlog/config.yml           its statuses, if there is one
 *   <folder>/backlog/tasks/task-1 - ….md  the tickets
 *   <folder>/backlog/completed/           done, and tidied away
 *   <folder>/backlog/archive/tasks/       dropped
 *   <folder>/backlog/docs/doc-1 - Shared design.md
 *                                         a plan's epic, which is ticket 0
 *
 * Ash changes the files where they are. Its work on the code happens in clones
 * of its own, so these changes are never on a ticket's branch.
 */
import { createHash } from "node:crypto";
import { constants, readFileSync } from "node:fs";
import { access, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { parse } from "yaml";
import { LABELS } from "../hosts/labels.js";
import { parseProject, projectName } from "../hosts/resolve.js";
import type { Status, TicketStatus } from "../hosts/status.js";
import type { Act, TicketHistory } from "../hosts/trust.js";
import type { Comment, Issue, LabelChange, Tracker } from "../hosts/types.js";
import { BACKLOG_MARKER, stamp } from "../planning/plan-folder.js";
import { oneLine, plain } from "../planning/text.js";
import { insidePath, readInside } from "../util/files.js";
import { KeyedMutex } from "../util/mutex.js";
import { editTicketFile, readTicketFile, type TicketEdit, type TicketFile } from "./ticket-file.js";

const TASKS = "backlog/tasks";
const COMPLETED = "backlog/completed";
const ARCHIVE = "backlog/archive/tasks";
const DOCS = "backlog/docs";
const CONFIG = "backlog/config.yml";

/** The epic's number. Tickets start at 1. */
const EPIC = 0;
const EPIC_FILE = /^doc-1 - Shared[ -]design\.md$/i;
const TICKET_FILE = /^([a-z][a-z0-9_]*)-(\d+)(?: - (.*))?\.md$/i;
const SUBTASK_FILE = /^[a-z][a-z0-9_]*-\d+(?:\.\d+)+(?: - .*)?\.md$/i;

/** Who the files' authors are to Ash: it can't tell them apart, and needn't. */
const PEOPLE = "someone who can change the files";

const CLOSED = /^(?:done|completed?|closed|shipped|cancell?ed|dropped|won't do)$/i;
const DROPPED = /^(?:cancell?ed|dropped|won't do)$/i;
const NOT_STARTED = /^(?:draft|backlog|to[ -]?do|new|open|ready|planned)$/i;

interface Found extends TicketFile {
  number: number;
  /** Its path in the folder. */
  path: string;
  place: typeof TASKS | typeof COMPLETED | typeof ARCHIVE;
  /** The title in the file's name, for a ticket that has no other. */
  named: string;
  changed: Date;
}

export interface FilesOptions {
  /** The project these tickets are wanted for, such as `acme/shop-web` or `gitlab:acme/shop`. */
  project?: string;
  /** Every project Ash is working on that takes its tickets from this folder. */
  all?: readonly string[];
  log?: (line: string) => void;
  now?: () => Date;
}

/** Runs of several tickets, and of several projects, change files in one folder. */
const perFile = new KeyedMutex();

const texts = (v: unknown): string[] =>
  (Array.isArray(v) ? v : [v]).flatMap((x) =>
    typeof x === "string" || typeof x === "number" ? [String(x)] : [],
  );
const text = (v: unknown): string => texts(v)[0]?.trim() ?? "";
const reason = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** A project's code alone, however its tickets were given. */
function codeOf(name: string): string {
  try {
    const { forge, path } = parseProject(name);
    return projectName({ forge, path });
  } catch {
    return name;
  }
}

/**
 * What names the folder in branches. Every plan numbers its tickets from 1, so
 * without it a project's second plan would take over the first one's branches.
 */
export function folderKey(dir: string): string {
  const name = basename(dir)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const key = /^[a-z]/.test(name) ? name : `files${name && `_${name}`}`;
  if (key.length <= 40) return key;
  return `${key.slice(0, 33)}_${createHash("sha256").update(key).digest("hex").slice(0, 6)}`;
}

export class FilesTracker implements Tracker {
  readonly kind = "files";
  readonly name: string;
  private readonly prefix: string;
  private readonly log: (line: string) => void;
  private readonly now: () => Date;
  private readonly said = new Set<string>();
  /** Why a ticket that was read can't be worked on here. */
  private readonly whys = new WeakMap<Issue, string>();

  constructor(
    /** The folder that `backlog` is in. */
    private readonly dir: string,
    private readonly opts: FilesOptions = {},
  ) {
    this.name = `files:${dir}`;
    this.log = opts.log ?? (() => undefined);
    this.now = opts.now ?? (() => new Date());
    let config: unknown;
    try {
      config = parse(readFileSync(join(dir, CONFIG), "utf8"));
    } catch {
      // There needn't be one.
    }
    const prefix = text((config as Record<string, unknown> | null | undefined)?.task_prefix);
    this.prefix = (prefix || "task").toUpperCase();
  }

  ticketName(n: number): string {
    return n === EPIC ? "doc-1" : `${this.prefix}-${String(n)}`;
  }

  branchKey(n: number): string {
    return `${folderKey(this.dir)}-${String(n)}`;
  }

  closingLine(n: number): string {
    return `For ${this.ticketName(n)}`;
  }

  private once(line: string): void {
    if (this.said.has(line)) return;
    this.said.add(line);
    this.log(line);
  }

  private async names(folder: string): Promise<string[]> {
    const real = await insidePath(this.dir, folder);
    return real === undefined ? [] : readdir(real);
  }

  /** The files there are for each ticket, those still to do first. */
  private async files(): Promise<Map<number, Pick<Found, "path" | "place" | "named">[]>> {
    const found = new Map<number, Pick<Found, "path" | "place" | "named">[]>();
    if (!(await stat(join(this.dir, TASKS)).catch(() => undefined))?.isDirectory())
      throw new Error(`There are no tickets in ${this.dir}: it has no ${TASKS} folder`);
    for (const place of [TASKS, COMPLETED, ARCHIVE] as const) {
      for (const name of (await this.names(place)).sort()) {
        const m = TICKET_FILE.exec(name);
        const n = Number(m?.[2]);
        if (m && n > 0) {
          const path = `${place}/${name}`;
          found.set(n, [...(found.get(n) ?? []), { path, place, named: m[3] ?? "" }]);
        } else if (place === TASKS && SUBTASK_FILE.test(name))
          this.once(`Leaving out ${name}: Ash only works on tickets with whole numbers`);
      }
    }
    return found;
  }

  private async read(n: number, files: Pick<Found, "path" | "place" | "named">[]): Promise<Found> {
    const [file, other] = files;
    if (!file) throw new Error(`There is no ${this.ticketName(n)} in ${join(this.dir, TASKS)}`);
    // Numbers of tickets that are gone can be used again, but not of those still there.
    if (other && other.place === file.place)
      throw new Error(`${this.ticketName(n)} is in two files: ${file.path} and ${other.path}`);
    const source = await readInside(this.dir, file.path);
    const real = await insidePath(this.dir, file.path);
    if (source === undefined || !real) throw new Error(`${file.path} is gone`);
    try {
      const { mtime } = await stat(real);
      return { ...readTicketFile(source), ...file, number: n, changed: mtime };
    } catch (err) {
      throw new Error(`${file.path} can't be read: ${reason(err)}`, { cause: err });
    }
  }

  private async one(n: number): Promise<Found> {
    return this.read(n, (await this.files()).get(n) ?? []);
  }

  /** Every ticket. One that can't be read is left out, and said once, so it can't hold up the others. */
  private async every(): Promise<Found[]> {
    const all: Found[] = [];
    for (const [n, files] of [...(await this.files())].sort(([a], [b]) => a - b)) {
      try {
        all.push(await this.read(n, files));
      } catch (err) {
        this.once(`Leaving out ${this.ticketName(n)}: ${reason(err)}`);
      }
    }
    return all;
  }

  private async config(): Promise<Record<string, unknown>> {
    const source = await readInside(this.dir, CONFIG);
    try {
      return ((parse(source ?? "") as unknown) ?? {}) as Record<string, unknown>;
    } catch (err) {
      throw new Error(`${CONFIG} can't be read: ${reason(err)}`, { cause: err });
    }
  }

  /** The folder's statuses. As in Backlog.md, the last one means done. */
  private async statuses(): Promise<Status[]> {
    const { statuses, default_status } = await this.config();
    const names = texts(statuses);
    const all = names.length ? names : ["To Do", "In Progress", "Done"];
    const first = text(default_status) || all[0] || "";
    return all.map((name, i) => ({
      id: name,
      name,
      stage:
        CLOSED.test(name) || i === all.length - 1
          ? "closed"
          : same(name, first) || NOT_STARTED.test(name)
            ? "before"
            : "started",
    }));
  }

  private toIssue(t: Found, statuses: readonly Status[], known: ReadonlySet<number>): Issue {
    const name = text(t.fields.status);
    const status = statuses.find((s) => same(s.name, name));
    const closed = t.place !== TASKS || status?.stage === "closed";
    const dropped = DROPPED.test(name) || (t.place === ARCHIVE && status?.stage !== "closed");
    const title = text(t.fields.title) || (/^#[^\S\n]+(.+)$/m.exec(t.text)?.[1] ?? "") || t.named;
    const issue: Issue = {
      number: t.number,
      title: oneLine(title) || this.ticketName(t.number),
      // Without Backlog.md's own marks: a code host would link "#1" to its first ticket.
      body: plain(t.text.replace(BACKLOG_MARKER, ""))
        .replace(/^(\s*[-*]\s+\[[ xX]\]\s+)#\d+\s+/gm, "$1")
        .trim(),
      state: closed ? "closed" : "open",
      html_url: join(this.dir, t.path),
      labels: texts(t.fields.labels).map((l) => ({ name: l })),
      state_reason: closed && dropped ? "not_planned" : null,
      assignees: texts(t.fields.assignee).map((a) => ({ login: a.replace(/^@/, "") })),
    };
    const why = this.whyNot(t, known);
    if (why) this.whys.set(issue, why);
    return issue;
  }

  private whyNot(t: Found, known: ReadonlySet<number>): string | undefined {
    const { project, all = [] } = this.opts;
    const name = this.ticketName(t.number);
    const made = text(t.fields.ticket);
    if (made) return `it was created in a tracker, so that is where it lives now: ${made}`;
    const repo = text(t.fields.repo);
    if (project) {
      if (repo && !same(codeOf(repo), project)) return `${name} is for ${repo}, not ${project}`;
      if (!repo && all.length > 1)
        return `${this.name} holds tickets for several repositories: set repo in its file to one of ${all.join(", ")}`;
    }
    const lost = texts(t.fields.dependencies).filter((d) => {
      const n = this.numberOf(d);
      return n === undefined || !known.has(n);
    });
    return lost.length ? `it depends on ${lost.join(", ")}, which Ash can't find` : undefined;
  }

  /** The number in `TASK-2` or `2`, if it is a ticket here. */
  private numberOf(id: string): number | undefined {
    const m = /^(?:([a-z][a-z0-9_]*)-)?(\d+)$/i.exec(id.trim());
    return m?.[2] && (!m[1] || same(m[1], this.prefix)) ? Number(m[2]) : undefined;
  }

  /** Whether a ticket is this project's to look after. One that names no project is left to the first. */
  private isOurs(t: Found): boolean {
    const { project, all = [] } = this.opts;
    if (!project) return true;
    const repo = text(t.fields.repo);
    return repo ? same(codeOf(repo), project) : (all[0] ?? project) === project;
  }

  private async issues(wanted: (t: Found) => boolean): Promise<Issue[]> {
    const all = await this.every();
    const statuses = await this.statuses();
    const known = new Set(all.map((t) => t.number));
    return all.filter(wanted).map((t) => this.toIssue(t, statuses, known));
  }

  async getIssue(n: number): Promise<Issue> {
    if (n === EPIC) {
      const epic = await this.epic();
      if (!epic) throw new Error(`There is no shared design in ${join(this.dir, DOCS)}`);
      return epic;
    }
    const t = await this.one(n);
    return this.toIssue(t, await this.statuses(), new Set((await this.files()).keys()));
  }

  whyNotOurs(issue: Issue): string | undefined {
    return this.whys.get(issue);
  }

  async listComments(n: number): Promise<Comment[]> {
    const t = await this.one(n);
    let at = "";
    return t.comments.map((c, i) => {
      // One typed by hand has no time: it came after the one above it, and by the file's last change.
      const created = c.created ?? [t.changed.toISOString(), at].sort().at(-1) ?? "";
      at = created;
      return {
        id: i + 1,
        body: c.body,
        created_at: created,
        html_url: join(this.dir, t.path),
        user: c.author ? { login: c.author.replace(/^@/, "") } : null,
      };
    });
  }

  async history(n: number): Promise<TicketHistory> {
    if (n === EPIC) return { released: [], written: [] };
    const t = await this.one(n);
    // Ash leaves a file alone when nothing in it changes, so its time is that of the last real change.
    const act: Act = { at: t.changed.toISOString(), by: PEOPLE, canWrite: true };
    return {
      released: texts(t.fields.labels).includes(LABELS.go) ? [act] : [],
      written: [act],
    };
  }

  /** Changes a ticket's file in one step, so that nothing ever reads half of it. */
  private change(n: number, edit: (t: Found) => TicketEdit | undefined): Promise<Found> {
    return perFile.run(`${this.dir}#${String(n)}`, async () => {
      const t = await this.one(n);
      const wanted = edit(t);
      if (!wanted) return t;
      const real = await insidePath(this.dir, t.path);
      const source = await readInside(this.dir, t.path);
      if (!real || source === undefined) throw new Error(`${t.path} is gone`);
      const now = this.now();
      const inFull = [t.fields.updated_date, t.fields.created_date].some((d) =>
        /\dT\d/.test(text(d)),
      );
      const fields = {
        // Backlog.md needs these, which a file typed by hand may lack.
        ...(t.fields.id ? {} : { id: this.ticketName(n) }),
        ...(t.fields.title ? {} : { title: this.toIssue(t, [], new Set()).title }),
        ...wanted.fields,
        updated_date: inFull ? now.toISOString().replace(/\.\d+Z$/, "Z") : stamp(now),
      };
      await replace(real, editTicketFile(source, { ...wanted, fields }, now));
      return t;
    });
  }

  async addComment(n: number, body: string): Promise<Comment> {
    const t = await this.change(n, () => ({
      add: [{ author: "Ash", created: this.now().toISOString(), body }],
    }));
    return {
      id: t.comments.length + 1,
      body,
      created_at: this.now().toISOString(),
      html_url: join(this.dir, t.path),
      user: { login: "Ash" },
    };
  }

  async setLabels(n: number, change: LabelChange): Promise<void> {
    await this.change(n, (t) => {
      const before = texts(t.fields.labels);
      const kept = before.filter((l) => !change.remove?.includes(l));
      const labels = [...new Set([...kept, ...(change.add ?? [])])];
      if (labels.length === before.length && labels.every((l) => before.includes(l)))
        return undefined;
      return { fields: { labels } };
    });
  }

  async status(n: number): Promise<TicketStatus> {
    const [t, choices] = [await this.one(n), await this.statuses()];
    const name = text(t.fields.status);
    return {
      now: choices.find((s) => same(s.name, name)),
      choices,
      move: (to) => this.move(n, to),
    };
  }

  private async move(n: number, to: Status): Promise<void> {
    await this.change(n, (t) =>
      text(t.fields.status) === to.name ? undefined : { fields: { status: to.name } },
    );
  }

  /** Nothing else closes a ticket here when its pull request is merged. */
  async finish(n: number): Promise<void> {
    const closed = (await this.statuses()).filter((s) => s.stage === "closed");
    const done = closed.find((s) => !DROPPED.test(s.name));
    if (!done) throw new Error(`${CONFIG} has no status for a ticket that is done`);
    await this.move(n, done);
  }

  /** Labels are only words in a file. */
  ensureLabels(): Promise<void> {
    return Promise.resolve();
  }

  async issuesWithLabel(label: string, state: "open" | "closed" = "open"): Promise<Issue[]> {
    const { all = [] } = this.opts;
    const issues = await this.issues((t) => {
      if (!texts(t.fields.labels).includes(label)) return false;
      if (this.isOurs(t)) return true;
      // Released for a repository nobody is watching, which someone should hear about once.
      const repo = codeOf(text(t.fields.repo));
      if (repo && label === LABELS.go && !all.some((p) => same(p, repo)))
        this.once(`${this.ticketName(t.number)} isn't starting: Ash isn't watching ${repo}`);
      return false;
    });
    const epic = label === LABELS.epic && state === "open" ? await this.epic() : undefined;
    return [...(epic ? [epic] : []), ...issues.filter((i) => i.state === state)];
  }

  async openIssues(): Promise<Issue[]> {
    return (await this.issues((t) => this.isOurs(t))).filter((i) => i.state === "open");
  }

  allIssues(): Promise<Issue[]> {
    return this.issues((t) => this.isOurs(t));
  }

  async assign(n: number, who: string): Promise<string> {
    const name = who === "me" ? "Ash" : who.replace(/^@/, "");
    await this.change(n, () => ({ fields: { assignee: [`@${name}`] } }));
    return name;
  }

  async blockedBy(n: number): Promise<Issue[]> {
    if (n === EPIC) return [];
    const wanted = texts((await this.one(n)).fields.dependencies).map((d) => this.numberOf(d));
    const found = await this.issues((t) => wanted.includes(t.number));
    const missing = wanted.filter((w) => w !== undefined && !found.some((i) => i.number === w));
    return [
      ...found,
      // One that can't be read isn't done, as far as anyone can tell.
      ...missing.map((number): Issue => ({
        number: number ?? 0,
        title: "",
        body: null,
        state: "open",
        html_url: "",
        labels: [],
      })),
    ];
  }

  private async epicFile(): Promise<string | undefined> {
    const name = (await this.names(DOCS)).find((f) => EPIC_FILE.test(f));
    return name && `${DOCS}/${name}`;
  }

  /** A plan's shared design, unless its tickets now live in a tracker. */
  private async epic(): Promise<Issue | undefined> {
    const path = await this.epicFile();
    if (!path) return undefined;
    const file = readTicketFile((await readInside(this.dir, path)) ?? "");
    if (text(file.fields.ticket)) return undefined;
    const title = text((await this.config()).project_name) || text(file.fields.title);
    return {
      number: EPIC,
      title: oneLine(title),
      body: file.text.trim(),
      state: "open",
      html_url: join(this.dir, path),
      labels: [{ name: LABELS.epic }],
    };
  }

  parentIssue(n: number): Promise<Issue | undefined> {
    return n === EPIC ? Promise.resolve(undefined) : this.epic();
  }

  subIssues(n: number): Promise<Issue[]> {
    return n === EPIC ? this.issues((t) => t.place !== ARCHIVE) : Promise.resolve([]);
  }

  async setBody(n: number, body: string): Promise<void> {
    if (n !== EPIC) {
      await this.change(n, () => ({ text: `\n${body.trim()}\n` }));
      return;
    }
    await perFile.run(`${this.dir}#0`, async () => {
      const path = await this.epicFile();
      const real = path && (await insidePath(this.dir, path));
      const source = path && (await readInside(this.dir, path));
      if (!real || source === undefined) throw new Error("the shared design is gone");
      const edit = { text: `\n${body.trim()}\n` };
      await replace(real, editTicketFile(source, edit, this.now()));
    });
  }

  linksNote(): Promise<string> {
    return Promise.resolve("the dependencies in each ticket's file");
  }

  /** Also says which files Ash can't read, which a run only mentions. */
  async checkAccess(): Promise<void> {
    await this.config();
    const problems: string[] = [];
    for (const [n, files] of await this.files()) {
      try {
        const { path } = await this.read(n, files);
        await access(join(this.dir, path), constants.R_OK | constants.W_OK);
      } catch (err) {
        problems.push(reason(err));
      }
    }
    await access(join(this.dir, TASKS), constants.W_OK);
    if (problems.length) throw new Error(problems.join("; "));
  }

  private readonly already = (): Promise<never> =>
    Promise.reject(
      new Error(
        `${this.name} is a folder of files, which plans aren't created in: a plan's own files can be built from as they are`,
      ),
    );
  createIssue = this.already;
  addBlocker = this.already;
  addToEpic = this.already;
}

/** Replaces a file in one step, keeping its permissions. */
async function replace(path: string, text: string): Promise<void> {
  const { mode } = await stat(path);
  const draft = join(dirname(path), `.${basename(path)}.ash`);
  await rm(draft, { force: true });
  await writeFile(draft, text, { flag: "wx", mode });
  await rename(draft, path);
}
