import { epicOf, idOf, keyOf, sameTracker, ticketsOf, type TicketId } from "../hosts/links.js";
import type { Hosts, Issue, Tracker } from "../hosts/types.js";
import type { BoardSettings } from "../project/config.js";
import { BoardError, type Board, type BoardState } from "./board.js";
import {
  belongs,
  epicState,
  isDropped,
  isEpic,
  matchColumns,
  STATE_NAMES,
  ticketState,
  ticketsUnderReview,
  type State,
} from "./rules.js";

export interface BoardSyncOptions {
  projects: readonly Hosts[];
  /** A project's board settings, read afresh. Undefined if it doesn't use a board. */
  settings: (project: Hosts) => Promise<BoardSettings | undefined>;
  /** Signs in to a board by its address. */
  open: (url: string) => Promise<Board>;
  /** Say what would change, and change nothing. */
  check?: boolean;
  /** How long between reading everything again, which catches changes made by hand. */
  everythingEveryMs?: number;
  now?: () => Date;
  log?: (line: string) => void;
}

type AnyState = State | "in_progress";

interface OpenBoard {
  board: Board;
  state: BoardState;
}

/** A project whose board Ash could read, until everything is read again. */
interface Active extends OpenBoard {
  settings: BoardSettings;
  columns: ReturnType<typeof matchColumns>;
  /** Tickets changed since this need looking at. */
  since: Date;
}

/** Tickets to look at in each project, by number. */
type Todo = Map<Hosts, Map<number, Issue>>;

/** GitHub and others can be a little behind, and their clocks can differ from this one. */
const OVERLAP_MS = 2 * 60_000;

const reason = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Keeps project boards true to their tickets. Every few minutes it reads
 * everything, and in between only the tickets that changed. It works out what
 * each card should say and changes only those that differ, so it can stop at
 * any point and carry on later.
 */
export class BoardSync {
  private readonly now: () => Date;
  private readonly log: (line: string) => void;
  private readonly active = new Map<Hosts, Active>();
  /** Each project's tickets that open pull requests will close. */
  private readonly underReview = new Map<Hosts, Set<string>>();
  /** The state each ticket was last seen in, by key. */
  private readonly seen = new Map<string, State>();
  private readonly found = new Map<Hosts, string[]>();
  private everythingAt: number | undefined;
  private stopped = false;
  /** Problems already logged, so that each is logged once and not every few minutes. */
  private logged = new Set<string>();
  /** How many cards it has changed, or would have. */
  changed = 0;

  constructor(private readonly opts: BoardSyncOptions) {
    this.now = opts.now ?? (() => new Date());
    this.log = opts.log ?? (() => undefined);
  }

  /** What is wrong with each project's board, as last found. */
  problems(): string[] {
    return [...this.found].flatMap(([p, all]) =>
      all.map((why) => `${p.forge.path}: board: ${why}`),
    );
  }

  /** How many projects have a board that Ash can read. */
  get boards(): number {
    return this.active.size;
  }

  /** Stop at the next change. */
  stop(): void {
    this.stopped = true;
  }

  /** Brings every board up to date. Problems with one project don't stop the others. */
  async sync(): Promise<void> {
    const at = this.now();
    const every = this.opts.everythingEveryMs ?? 5 * 60_000;
    const everything = this.everythingAt === undefined || at.getTime() - this.everythingAt >= every;
    if (everything) {
      this.everythingAt = at.getTime();
      await this.openAll(at);
    }
    // Read every project before changing any: an epic's tickets can be in several.
    const todo: Todo = new Map(this.opts.projects.map((p) => [p, new Map<number, Issue>()]));
    for (const [project, issues] of todo) {
      await this.attempt(project, async (active) => {
        for (const issue of await this.readChanged(project, active, everything, at, todo))
          issues.set(issue.number, issue);
      });
    }
    for (const [project, issues] of todo) {
      const inOrder = [...issues.values()].sort((a, b) => a.number - b.number);
      await this.attempt(project, (active) => this.update(project, active, inOrder));
    }
    const problems = this.problems();
    for (const line of problems) if (!this.logged.has(line)) this.log(line);
    this.logged = new Set(problems);
  }

  /** Works on one project. After a failure it is left until everything is read again. */
  private async attempt(project: Hosts, work: (active: Active) => Promise<void>): Promise<void> {
    const active = this.active.get(project);
    if (this.stopped || !active) return;
    try {
      await work(active);
    } catch (err) {
      this.active.delete(project);
      this.problem(project, reason(err));
    }
  }

  private problem(project: Hosts, why: string): void {
    const all = this.found.get(project) ?? [];
    if (all.includes(why)) return;
    this.found.set(project, [...all, why]);
  }

  /** Reads every project's settings and board. */
  private async openAll(at: Date): Promise<void> {
    this.active.clear();
    this.found.clear();
    const boards = new Map<string, Promise<OpenBoard>>();
    for (const project of this.opts.projects) {
      if (this.stopped) return;
      try {
        const settings = await this.opts.settings(project);
        if (!settings) continue;
        const opening =
          boards.get(settings.url) ??
          this.opts
            .open(settings.url)
            .then(async (board) => ({ board, state: await board.read() }));
        boards.set(settings.url, opening);
        const { board, state } = await opening;
        const cannot = board.whyNotFrom(project.tracker);
        if (cannot) throw new BoardError(cannot);
        const columns = matchColumns(settings.columns, state.columns);
        if (state.readOnly) {
          if (!this.opts.check) throw new BoardError(state.readOnly);
          this.problem(project, state.readOnly);
        }
        this.active.set(project, { board, state, settings, columns, since: at });
      } catch (err) {
        this.problem(project, reason(err));
      }
    }
  }

  /** The tickets that changed, or all of them. Epics they belong to are added to `todo`. */
  private async readChanged(
    project: Hosts,
    active: Active,
    everything: boolean,
    at: Date,
    todo: Todo,
  ): Promise<Issue[]> {
    const { tracker, forge, elsewhere } = project;
    const since = new Date(active.since.getTime() - OVERLAP_MS);
    const issues = await tracker.allIssues(everything ? undefined : since);
    if (issues.length) {
      const pulls = await forge.openPulls();
      this.underReview.set(project, ticketsUnderReview(pulls, tracker, elsewhere?.gitlabUrl));
    }
    for (const issue of issues) {
      if (isEpic(issue)) continue;
      const id = idOf(tracker, issue);
      const state = this.stateOf(id, issue);
      const changed = this.seen.get(keyOf(id)) !== state;
      this.seen.set(keyOf(id), state);
      if (everything || !changed) continue;
      // An epic that can't be read now is looked at again when everything is.
      const epic = await epicOf(tracker, issue, elsewhere).catch(() => undefined);
      if (!epic || !isEpic(epic.issue)) continue;
      for (const [home, own] of todo) {
        if (sameTracker(home.tracker.name, epic.tracker.name))
          own.set(epic.issue.number, epic.issue);
      }
    }
    active.since = at;
    return issues;
  }

  private stateOf(id: TicketId, issue: Issue): State {
    const key = keyOf(id);
    return ticketState(
      issue,
      [...this.underReview.values()].some((keys) => keys.has(key)),
    );
  }

  /** An epic's state, from its tickets in every repository. An epic can hold other epics. */
  private async stateOfEpic(
    project: Hosts,
    tracker: Tracker,
    epic: Issue,
    above: ReadonlySet<string> = new Set(),
  ): Promise<ReturnType<typeof epicState>> {
    if (epic.state === "closed") return "done";
    const inside = new Set([...above, keyOf(idOf(tracker, epic))]);
    const states: (AnyState | undefined)[] = [];
    for (const child of await ticketsOf(tracker, epic, project.elsewhere)) {
      if (child.why !== undefined) states.push(undefined);
      else if (isDropped(child.issue) || inside.has(keyOf(child.id))) continue;
      else if (isEpic(child.issue))
        states.push(await this.stateOfEpic(project, child.tracker, child.issue, inside));
      else states.push(this.stateOf(child.id, child.issue));
    }
    return epicState(epic, states);
  }

  /** Puts these tickets' cards where they should be. */
  private async update(project: Hosts, active: Active, issues: readonly Issue[]): Promise<void> {
    const { tracker } = project;
    let failures = 0;
    for (const issue of issues) {
      if (this.stopped) return;
      if (!belongs(issue, active.settings.exclude)) continue;
      const epic = isEpic(issue);
      if (epic && active.board.noEpics) {
        this.problem(project, `epics are left out: ${active.board.noEpics}`);
        continue;
      }
      try {
        const state = epic
          ? await this.stateOfEpic(project, tracker, issue)
          : this.stateOf(idOf(tracker, issue), issue);
        await this.place(project, active, issue, state);
      } catch (err) {
        // One ticket's trouble is its own. Being refused, or trouble with several, is the board's.
        failures += 1;
        if (err instanceof BoardError || failures >= 3) throw err;
        this.problem(project, `${tracker.ticketName(issue.number)}: ${reason(err)}`);
      }
    }
  }

  private async place(
    project: Hosts,
    { board, state: on, columns }: Active,
    issue: Issue,
    state: AnyState,
  ): Promise<void> {
    const wanted = columns[state];
    const column = wanted[0];
    const card = on.find(issue);
    if (card?.archived || column === undefined) return;
    if (card?.column !== undefined && wanted.includes(card.column)) return;
    const { check } = this.opts;
    let what: string;
    if (card) {
      const from = card.column ? `"${card.column}"` : "no column";
      what = `${check ? "would move" : "moved"} from ${from} to "${column}"`;
    } else {
      what = `${check ? "would be added" : "added"} to "${column}"`;
    }
    if (!check) {
      const own = card ?? (await board.add(issue));
      if (own.archived) return;
      if (own.column !== column) await board.move(own, column);
    }
    const name = `${project.forge.path} ${project.tracker.ticketName(issue.number)}`;
    this.changed += 1;
    this.log(`${name} "${issue.title}": ${what}: it is ${STATE_NAMES[state]}`);
  }
}
