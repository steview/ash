/**
 * `ash plan apply`: turns a plan folder into an epic and tickets in the
 * projects' own trackers. Each ticket's address goes back into its file as
 * soon as it exists, so running it again carries on and never makes two.
 */

import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { connect as signIn } from "../hosts/connect.js";
import { refreshEpicTree } from "../hosts/epic.js";
import { LABELS } from "../hosts/labels.js";
import {
  blockersOf,
  idOf,
  keyOf,
  nameFrom,
  refFrom,
  sameTracker,
  ticketIn,
  ticketsOf,
  type Elsewhere,
  type TicketId,
} from "../hosts/links.js";
import { parseProject, projectName, ticketsName, type ProjectSpec } from "../hosts/resolve.js";
import type { Issue, Tracker } from "../hosts/types.js";
import type { Prompter } from "../project/prompter.js";
import { rounds } from "../tree/graph.js";
import { readInside } from "../util/files.js";
import type { Suite } from "./catalog.js";
import {
  begun,
  EPIC,
  planProblems,
  planTree,
  readPlan,
  recordTicket,
  type Plan,
  type PlannedTicket,
} from "./plan-folder.js";
import { CATALOG } from "./plan.js";
import { connector, offerRepos } from "./repos.js";
import { key, plural, readSuite, type PlanningDeps } from "./suite.js";

export interface ApplyOptions {
  dir: string;
  /** The project the epic goes in, instead of the one the list of repositories names. */
  epics?: string;
  /** Create everything without asking. Without it, and with no terminal to ask in, nothing is created. */
  yes?: boolean;
}

/** The trackers a plan's tickets go in. Tests put their own here. */
export type Trackers = (
  projects: readonly ProjectSpec[],
) => Promise<{ trackers: Tracker[]; elsewhere: Elsewhere }>;

/** A ticket that exists in a tracker. */
interface Made {
  tracker: Tracker;
  id: TicketId;
  url: string;
}

/** The projects a plan is about: from its list of repositories, or from its tickets if it has none. */
function projectsOf(plan: Plan, suite: Suite | undefined): ProjectSpec[] {
  const all = suite
    ? suite.repos.map((r) => r.project)
    : plan.tickets.map((t) => parseProject(t.repo));
  return all.filter((p, i) => all.findIndex((q) => key(q) === key(p)) === i);
}

/** Where the epic goes: what was asked for, then the list's own choice, then the first ticket's project. */
function epicProject(
  opts: ApplyOptions,
  suite: Suite | undefined,
  projects: readonly ProjectSpec[],
): ProjectSpec {
  if (opts.epics) {
    const asked = parseProject(opts.epics);
    return projects.find((p) => key(p) === key(asked)) ?? asked;
  }
  const chosen = suite?.repos.find((r) => r.name === suite.epics)?.project ?? projects[0];
  if (!chosen) throw new Error("the plan names no repository");
  return chosen;
}

const COMMON = new Set(
  "a an and as at by can for from in is it its of on or the to with".split(" "),
);
const words = (title: string): Set<string> =>
  new Set(
    title
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((w) => w && !COMMON.has(w))
      .map((w) => (w.length > 3 ? w.replace(/(ing|ed|es|s)$/, "") : w)),
  );
const plainTitle = (title: string): string =>
  title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/** The open ticket most like a title, if any is alike enough to ask about. */
export function lookalike(
  title: string,
  open: readonly Issue[],
): { issue: Issue; same: boolean } | undefined {
  const same = open.find((i) => plainTitle(i.title) === plainTitle(title));
  if (same) return { issue: same, same: true };
  const mine = words(title);
  let best: { issue: Issue; score: number } | undefined;
  for (const issue of open) {
    const theirs = words(issue.title);
    const shared = [...mine].filter((w) => theirs.has(w)).length;
    const score = shared / new Set([...mine, ...theirs]).size;
    if (shared >= 2 && score >= 0.6 && score > (best?.score ?? 0)) best = { issue, score };
  }
  return best && { issue: best.issue, same: false };
}

/** Criteria without their numbers: trackers would link "#1" to their first ticket. */
const criteriaIn = (text: string): string =>
  text.replace(/^(\s*[-*]\s+\[[ xX]\]\s+)#\d+\s+/gm, "$1");

/** Creates what doesn't exist yet. False if something has to happen first. */
export async function applyPlan(opts: ApplyOptions, deps: PlanningDeps): Promise<boolean> {
  const { say, ask, env } = deps;
  const { dir } = opts;
  const plan = await readPlan(dir);
  const started = begun(plan);
  if (started.length && !plan.tickets.some((t) => t.ticket))
    throw new Error(
      `work on ${started.join(", ")} has started from the files in ${dir}, so creating tickets too would do it twice`,
    );
  const listed = await readInside(dir, CATALOG);
  const suite = listed?.trim() ? readSuite(listed, join(dir, CATALOG), env) : undefined;
  const problems = planProblems(plan, plan.tickets.map((t) => t.repo).filter(Boolean));
  if (problems.length)
    throw new Error(`${dir} isn't ready:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  const listedProjects = projectsOf(plan, suite);
  const home = epicProject(opts, suite, listedProjects);
  // Only the repositories this plan needs, so a list can hold ones that don't exist yet.
  const projects = listedProjects.filter(
    (p) => key(p) === key(home) || plan.tickets.some((t) => key(parseProject(t.repo)) === key(p)),
  );
  for (const t of plan.tickets) {
    const project = parseProject(t.repo);
    if (!projects.some((p) => key(p) === key(project))) {
      if (suite) throw new Error(`${t.id}'s repo is ${t.repo}, which isn't in ${CATALOG}`);
      projects.push(project);
    }
  }
  if (!projects.some((p) => key(p) === key(home))) projects.push(home);

  if (!(await allExist(projects, suite, deps))) return false;

  const { trackers, elsewhere } = await (deps.trackers ?? signInTo(deps))(projects);
  const trackerOf = (p: ProjectSpec): Tracker => {
    const t = trackers[projects.findIndex((q) => key(q) === key(p))];
    if (!t) throw new Error(`no tracker for ${projectName(p)}`);
    return t;
  };
  const epicTracker = trackerOf(home);
  const order = rounds(planTree(plan))
    .flat()
    .map((t) => plan.tickets.find((p) => p.id === t.key))
    .filter((t) => t !== undefined);

  const made = new Map<string, Made>();
  const known = (tracker: Tracker, url: string | undefined, what: string): Made | undefined => {
    if (!url) return undefined;
    const id = ticketIn(url, tracker, elsewhere);
    if (!id || !sameTracker(id.tracker, tracker.name))
      throw new Error(`${what} says it is ${url}, which isn't a ticket in ${tracker.name}`);
    return { tracker, id, url };
  };
  const epicMade = known(epicTracker, plan.ticket, "the shared design");
  if (epicMade) made.set(EPIC, epicMade);
  for (const t of order) {
    const before = known(trackerOf(parseProject(t.repo)), t.ticket, t.id);
    if (before) made.set(t.id, before);
  }
  const left = order.filter((t) => !made.has(t.id));
  const carryingOn = made.size > 0;
  if (carryingOn && !left.length)
    say("Every ticket was created already, so this only checks the links between them.");
  else if (carryingOn) say(`${plural(order.length - left.length, "ticket")} created already`);

  showWork(plan, order, made, epicTracker, trackerOf, ask, say);
  const reuse = await findLookalikes(left, made, trackerOf, carryingOn, deps);
  const count = left.length - reuse.size;
  if (!opts.yes && (count || !epicMade)) {
    const what = [
      ...(epicMade ? [] : [`the epic in ${epicTracker.name}`]),
      ...(count ? [plural(count, "ticket")] : []),
    ].join(" and ");
    if (!ask) {
      say(`Nothing was created: there is no terminal to ask in. Add --yes to create ${what}.`);
      return false;
    }
    if (!(await ask.confirm(`Create ${what}?`, true))) {
      say("Nothing was created.");
      return false;
    }
  }

  const labels = labelsFor(projects);
  for (const t of new Set([epicTracker, ...left.map((x) => trackerOf(parseProject(x.repo)))]))
    await t.ensureLabels();

  let epic = made.get(EPIC);
  if (!epic) {
    // An earlier try may have made the epic, and stopped before it could note that down.
    const twin = (await epicTracker.issuesWithLabel(LABELS.epic)).find(
      (i) => plainTitle(i.title) === plainTitle(plan.title),
    );
    const issue =
      twin ??
      (await epicTracker.createIssue({
        title: plan.title,
        body: `${criteriaIn(plan.epic)}\n`,
        labels: [LABELS.epic, ...labels(home)],
      }));
    await recordTicket(dir, plan.file ?? "", issue.html_url);
    epic = { tracker: epicTracker, id: idOf(epicTracker, issue), url: issue.html_url };
    made.set(EPIC, epic);
    say(`${twin ? "Using" : "Created"} the epic ${plan.title}: ${epic.url}`);
  }

  const inEpic = new Set(
    (await ticketsOf(epicTracker, await epicTracker.getIssue(epic.id.number), elsewhere)).map((c) =>
      keyOf(c.id),
    ),
  );
  const listedInEpic: Made[] = [];
  for (const t of order) {
    const tracker = trackerOf(parseProject(t.repo));
    let now = made.get(t.id);
    let created: string | undefined;
    try {
      if (!now) {
        const old = reuse.get(t.id);
        created = old ? undefined : bodyOf(t, tracker, made);
        const issue =
          old ??
          (await tracker.createIssue({
            title: t.title,
            body: created ?? "",
            labels: labels(parseProject(t.repo)),
          }));
        now = { tracker, id: idOf(tracker, issue), url: issue.html_url };
        await recordTicket(dir, t.file ?? "", now.url);
        made.set(t.id, now);
        say(`${old ? "Using" : "Created"} ${t.id} ${t.title}: ${now.url}`);
      }
      const native = await link(t, now, epic, made, inEpic, elsewhere, created);
      if (!native) listedInEpic.push(now);
      // Trackers limit how much can be created a minute.
      if (left.length > 10) await sleep(2000);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      throw new Error(
        `${t.id} isn't finished: ${why}\nEverything made so far is noted in ${dir}. Run the same command again to carry on.`,
        { cause: err },
      );
    }
  }
  await finishNames(plan, order, made, listedInEpic);
  await refreshEpicTree(epicTracker, epic.id.number, elsewhere);

  say(`The epic, with the order to work in: ${epic.url}`);
  say(
    `Change tickets in the tracker from now on. When you are happy with one, label it ${LABELS.go} and Ash builds it once what blocks it is done:`,
  );
  say(`  ash serve ${projects.map((p) => `--repo ${projectName(p)}`).join(" ")}`);
  return true;
}

/** Signs in to every project, by itself so that they can have different owners. */
const signInTo =
  (deps: PlanningDeps): Trackers =>
  async (projects) => {
    const trackers: Tracker[] = [];
    let elsewhere: Elsewhere | undefined;
    for (const p of projects) {
      const hosts = (await signIn([p], deps.exec, deps.env)).projects[0];
      if (!hosts?.elsewhere) throw new Error(`could not sign in to ${projectName(p)}`);
      trackers.push(hosts.tracker);
      elsewhere ??= hosts.elsewhere;
    }
    if (!elsewhere) throw new Error("the plan names no repository");
    return { trackers, elsewhere };
  };

/** Whether every repository exists, once the person has had the chance to create those that don't. */
async function allExist(
  projects: readonly ProjectSpec[],
  suite: Suite | undefined,
  deps: PlanningDeps,
): Promise<boolean> {
  const connect = deps.connect ?? connector(deps.exec, deps.env);
  const missing = [];
  for (const project of projects) {
    if (await (await connect(project)).repo.exists()) continue;
    const about = suite?.repos.find((r) => key(r.project) === key(project));
    missing.push({ project, description: about?.description ?? "" });
  }
  const left = await offerRepos(missing, connect, deps.say, deps.ask);
  if (!left.length) return true;
  deps.say(
    `No tickets were created. Once ${left.length === 1 ? "that repository exists" : "those repositories exist"}, run the same command again.`,
  );
  return false;
}

/** With several repositories in one Linear team or Jira project, a label says which one a ticket is for. */
function labelsFor(projects: readonly ProjectSpec[]): (p: ProjectSpec) => string[] {
  return (p) => {
    const own = projects.find((q) => key(q) === key(p)) ?? p;
    const shared = projects.filter(
      (q) => own.tickets && q.tickets && ticketsName(q.tickets) === ticketsName(own.tickets),
    );
    return shared.length > 1 ? [own.path] : [];
  };
}

function showWork(
  plan: Plan,
  order: readonly PlannedTicket[],
  made: ReadonlyMap<string, Made>,
  epicTracker: Tracker,
  trackerOf: (p: ProjectSpec) => Tracker,
  ask: Prompter | undefined,
  say: (line: string) => void,
): void {
  const lines = [
    `Epic: ${plan.title} (${made.get(EPIC)?.url ?? epicTracker.name})`,
    ...order.map((t) => {
      const where = made.get(t.id)?.url ?? trackerOf(parseProject(t.repo)).name;
      const after = t.dependencies.length ? `, after ${t.dependencies.join(", ")}` : "";
      return `${t.id} ${t.title} (${where})${after}`;
    }),
  ];
  if (ask) ask.note(lines.join("\n"), "To create");
  else for (const line of lines) say(line);
}

/**
 * Compares the plan with the open tickets, for the first time: the planner
 * never sees them. The person decides about each that looks alike.
 */
async function findLookalikes(
  left: readonly PlannedTicket[],
  made: ReadonlyMap<string, Made>,
  trackerOf: (p: ProjectSpec) => Tracker,
  carryingOn: boolean,
  { say, ask }: PlanningDeps,
): Promise<Map<string, Issue>> {
  const reuse = new Map<string, Issue>();
  const open = new Map<Tracker, Issue[]>();
  const taken = new Set([...made.values()].map((m) => keyOf(m.id)));
  for (const t of left) {
    const tracker = trackerOf(parseProject(t.repo));
    let issues = open.get(tracker);
    if (!issues) {
      issues = await tracker.openIssues();
      open.set(tracker, issues);
    }
    const like = lookalike(
      t.title,
      issues.filter((i) => !taken.has(keyOf(idOf(tracker, i)))),
    );
    if (!like) continue;
    const { issue, same } = like;
    const name = `${nameFrom(tracker, idOf(tracker, issue))} ${issue.title}`;
    let use = same;
    // Carrying on, one with the same title is this ticket: Ash stopped before it noted it down.
    if (!(same && carryingOn)) {
      if (ask) {
        const choice = await ask.select(
          `${t.id} ${t.title} looks like ${name} (${issue.html_url})`,
          [
            { value: "use", label: "Use that ticket, as it is" },
            { value: "create", label: "Create a new one as well" },
          ],
          same ? "use" : "create",
        );
        use = choice === "use";
      } else
        say(
          `${t.id} ${t.title} looks like ${name}: ${same ? "using that one" : "creating a new one as well"}`,
        );
    }
    if (!use) continue;
    reuse.set(t.id, issue);
    taken.add(keyOf(idOf(tracker, issue)));
  }
  return reuse;
}

/** A ticket's text, with other planned tickets named as its tracker names them, where they exist. */
const withNames = (text: string, from: Tracker, made: ReadonlyMap<string, Made>): string =>
  text.replace(/\b[A-Z]+-\d+(?:\.\d+)*\b/g, (id) => {
    const m = made.get(id);
    return m ? refFrom(from, m.id, m.url) : id;
  });

const bodyOf = (t: PlannedTicket, tracker: Tracker, made: ReadonlyMap<string, Made>): string =>
  [
    withNames(t.description, tracker, made),
    "",
    "## Acceptance criteria",
    "",
    ...t.criteria.map((c) => `- [ ] ${withNames(c, tracker, made)}`),
    "",
  ].join("\n");

/**
 * Adds the links a ticket lacks: its epic and its blockers. Those its tracker
 * can't hold are written in its description. False if the epic has to list it.
 */
async function link(
  t: PlannedTicket,
  now: Made,
  epic: Made,
  made: ReadonlyMap<string, Made>,
  inEpic: ReadonlySet<string>,
  elsewhere: Elsewhere,
  created: string | undefined,
): Promise<boolean> {
  const { tracker, id } = now;
  let body = created ?? "";
  let linked = new Set<string>();
  if (created === undefined) {
    const issue = await tracker.getIssue(id.number);
    body = issue.body ?? "";
    linked = new Set((await blockersOf(tracker, issue, elsewhere)).map((b) => keyOf(b.id)));
  }
  const written: Made[] = [];
  for (const d of t.dependencies) {
    const blocker = made.get(d);
    if (!blocker) throw new Error(`${d} doesn't exist yet`);
    if (linked.has(keyOf(blocker.id))) continue;
    if (!(await tracker.addBlocker(id.number, blocker.id))) written.push(blocker);
  }
  const isIn = inEpic.has(keyOf(id));
  const native = isIn || (await epic.tracker.addToEpic(epic.id.number, id));
  const partOf = `Part of ${refFrom(tracker, epic.id, epic.url)}`;
  const lines = written.map((b) => `- ${refFrom(tracker, b.id, b.url)}`);
  const text = withSection(
    native || body.includes(partOf) ? body : `${partOf}\n\n${body}`,
    "Blocked by",
    lines,
  );
  if (text !== body) await tracker.setBody(id.number, text);
  return native;
}

/** Adds lines to a section of a description, which is made at the end if it isn't there. */
export function withSection(body: string, heading: string, lines: readonly string[]): string {
  if (!lines.length) return body;
  const at = new RegExp(`^## ${heading}[^\\S\\n]*$`, "im").exec(body);
  if (!at) return `${body.trimEnd()}\n\n## ${heading}\n\n${lines.join("\n")}\n`;
  const start = at.index + at[0].length;
  const end = /^#{1,6}\s/m.exec(body.slice(start))?.index;
  const section = end === undefined ? body.slice(start) : body.slice(start, start + end);
  const rest = end === undefined ? "" : `\n${body.slice(start + end)}`;
  return `${body.slice(0, start)}${section.trimEnd()}\n${lines.join("\n")}\n${rest}`;
}

/** Once everything exists: lists what the epic can't link, and gives planned ids their real names. */
async function finishNames(
  plan: Plan,
  order: readonly PlannedTicket[],
  made: ReadonlyMap<string, Made>,
  listed: readonly Made[],
): Promise<void> {
  const epic = made.get(EPIC);
  if (!epic) return;
  const { body } = await epic.tracker.getIssue(epic.id.number);
  const text = withSection(
    withNames(body ?? "", epic.tracker, made),
    "Tickets",
    listed.map((m) => `- ${refFrom(epic.tracker, m.id, m.url)}`),
  );
  if (text !== body) await epic.tracker.setBody(epic.id.number, text);
  const ids = plan.tickets.map((t) => t.id);
  for (const t of order) {
    const m = made.get(t.id);
    // A ticket can name one that was made after it.
    const names = `${t.description}\n${t.criteria.join("\n")}`;
    if (!m || !ids.some((id) => names.includes(id))) continue;
    const { body: before } = await m.tracker.getIssue(m.id.number);
    const after = withNames(before ?? "", m.tracker, made);
    if (after !== before) await m.tracker.setBody(m.id.number, after);
  }
}
