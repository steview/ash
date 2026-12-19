/**
 * An epic's dependency tree: its tickets and which ones block which.
 *
 * Everything here is pure, so the same code draws the tree for the CLI,
 * for the epic's description and for tests.
 */

export const STATUSES = ["done", "review", "running", "ready", "blocked"] as const;
export type Status = (typeof STATUSES)[number];

export interface Ticket {
  /** Stable id within the tree, such as an issue number ("#12") or a scenario key. */
  readonly key: string;
  readonly title: string;
  /** Keys of the tickets that must be done before this one can start. */
  readonly blockedBy: readonly string[];
  readonly status: Status;
  readonly url?: string;
}

export interface Tree {
  readonly epic: { readonly key: string; readonly title: string; readonly url?: string };
  readonly tickets: readonly Ticket[];
}

export class TreeError extends Error {
  override name = "TreeError";
}

/** Throws a TreeError if a ticket names an unknown blocker, a key repeats, or the tree has a cycle. */
export function validate(tree: Tree): void {
  const keys = new Set<string>();
  for (const t of tree.tickets) {
    if (keys.has(t.key)) throw new TreeError(`ticket ${t.key} appears twice`);
    keys.add(t.key);
  }
  for (const t of tree.tickets) {
    for (const b of t.blockedBy) {
      if (!keys.has(b)) throw new TreeError(`ticket ${t.key} is blocked by unknown ticket ${b}`);
      if (b === t.key) throw new TreeError(`ticket ${t.key} is blocked by itself`);
    }
  }
  const cycle = findCycle(tree);
  if (cycle) throw new TreeError(`dependency cycle: ${cycle.join(" -> ")}`);
}

function findCycle(tree: Tree): string[] | undefined {
  const byKey = indexByKey(tree);
  const state = new Map<string, "visiting" | "done">();
  const stack: string[] = [];

  const visit = (key: string): string[] | undefined => {
    const s = state.get(key);
    if (s === "done") return undefined;
    if (s === "visiting") return [...stack.slice(stack.indexOf(key)), key];
    state.set(key, "visiting");
    stack.push(key);
    for (const b of byKey.get(key)?.blockedBy ?? []) {
      const found = visit(b);
      if (found) return found;
    }
    stack.pop();
    state.set(key, "done");
    return undefined;
  };

  for (const t of tree.tickets) {
    const found = visit(t.key);
    if (found) return found.reverse();
  }
  return undefined;
}

function indexByKey(tree: Tree): Map<string, Ticket> {
  return new Map(tree.tickets.map((t) => [t.key, t]));
}

/**
 * Groups tickets into rounds: a ticket's round is one more than the latest round
 * of anything blocking it. Round 1 needs nothing, and every ticket in a round
 * could start once the rounds before it are done.
 */
export function rounds(tree: Tree): Ticket[][] {
  validate(tree);
  const byKey = indexByKey(tree);
  const memo = new Map<string, number>();
  const roundOf = (key: string): number => {
    const known = memo.get(key);
    if (known !== undefined) return known;
    const blockers = byKey.get(key)?.blockedBy ?? [];
    const r = blockers.length === 0 ? 1 : 1 + Math.max(...blockers.map(roundOf));
    memo.set(key, r);
    return r;
  };
  const result: Ticket[][] = [];
  for (const t of tree.tickets) {
    const r = roundOf(t.key);
    (result[r - 1] ??= []).push(t);
  }
  return result;
}

/** The longest chain of tickets that must happen one after another. */
export function criticalPath(tree: Tree): Ticket[] {
  validate(tree);
  const byKey = indexByKey(tree);
  const memo = new Map<string, Ticket[]>();
  const longestEndingAt = (key: string): Ticket[] => {
    const known = memo.get(key);
    if (known) return known;
    const ticket = byKey.get(key);
    if (!ticket) return [];
    let best: Ticket[] = [];
    for (const b of ticket.blockedBy) {
      const chain = longestEndingAt(b);
      if (chain.length > best.length) best = chain;
    }
    const chain = [...best, ticket];
    memo.set(key, chain);
    return chain;
  };
  let best: Ticket[] = [];
  for (const t of tree.tickets) {
    const chain = longestEndingAt(t.key);
    if (chain.length > best.length) best = chain;
  }
  return best;
}

/**
 * The most tickets that could ever be worked on at the same time: the largest
 * set in which no ticket depends on another, directly or through others.
 *
 * By Dilworth's theorem this is the ticket count minus a maximum matching in
 * the "must come before" relation, found here with simple augmenting paths
 * (fine for the tens of tickets an epic holds).
 */
export function maxParallel(tree: Tree): number {
  validate(tree);
  const keys = tree.tickets.map((t) => t.key);
  if (keys.length === 0) return 0;
  const before = transitiveBefore(tree);
  const matchedTo = new Map<string, string>();

  const augment = (from: string, seen: Set<string>): boolean => {
    for (const to of before.get(from) ?? []) {
      if (seen.has(to)) continue;
      seen.add(to);
      const current = matchedTo.get(to);
      if (current === undefined || augment(current, seen)) {
        matchedTo.set(to, from);
        return true;
      }
    }
    return false;
  };

  let matching = 0;
  for (const k of keys) if (augment(k, new Set())) matching += 1;
  return keys.length - matching;
}

/** For each ticket, every ticket that can only start after it (directly or not). */
function transitiveBefore(tree: Tree): Map<string, Set<string>> {
  const dependants = new Map<string, string[]>(tree.tickets.map((t) => [t.key, []]));
  for (const t of tree.tickets) for (const b of t.blockedBy) dependants.get(b)?.push(t.key);
  const result = new Map<string, Set<string>>();
  const reach = (key: string): Set<string> => {
    const known = result.get(key);
    if (known) return known;
    const set = new Set<string>();
    result.set(key, set);
    for (const d of dependants.get(key) ?? []) {
      set.add(d);
      for (const x of reach(d)) set.add(x);
    }
    return set;
  };
  for (const t of tree.tickets) reach(t.key);
  return result;
}

/** The part of the tree still to do: tickets that are not done, with done blockers dropped. */
export function remaining(tree: Tree): Tree {
  const open = new Set(tree.tickets.filter((t) => t.status !== "done").map((t) => t.key));
  return {
    epic: tree.epic,
    tickets: tree.tickets
      .filter((t) => open.has(t.key))
      .map((t) => ({ ...t, blockedBy: t.blockedBy.filter((b) => open.has(b)) })),
  };
}

export interface Summary {
  readonly total: number;
  readonly byStatus: Readonly<Record<Status, number>>;
  /** Most tickets that could run at once across the whole epic. */
  readonly maxParallel: number;
  /** Most tickets that could run at once across what is left. */
  readonly maxParallelRemaining: number;
  /** Tickets in the longest chain of what is left: the fewest rounds needed to finish. */
  readonly roundsRemaining: number;
}

export function summarise(tree: Tree): Summary {
  const byStatus = Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<Status, number>;
  for (const t of tree.tickets) byStatus[t.status] += 1;
  const left = remaining(tree);
  return {
    total: tree.tickets.length,
    byStatus,
    maxParallel: maxParallel(tree),
    maxParallelRemaining: maxParallel(left),
    roundsRemaining: criticalPath(left).length,
  };
}

/**
 * Works out a ticket's status from tracker facts. A closed ticket is done; an
 * open one is running or in review if Ash says so, otherwise blocked while any
 * blocker is still open, otherwise ready.
 */
export function deriveStatus(facts: {
  closed: boolean;
  running: boolean;
  inReview: boolean;
  openBlockers: number;
}): Status {
  if (facts.closed) return "done";
  if (facts.inReview) return "review";
  if (facts.running) return "running";
  return facts.openBlockers > 0 ? "blocked" : "ready";
}
