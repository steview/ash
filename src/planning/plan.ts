/** `ash plan`: splits a brief into tickets across repositories, as files, with a person's help. */

import { access, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { hash } from "../docker/images.js";
import { parseProject, projectName, splitPath, type ProjectSpec } from "../hosts/resolve.js";
import { Cancelled } from "../project/prompter.js";
import { slug } from "../naming.js";
import { entityName, renderCatalog, type Suite } from "./catalog.js";
import type { Desk } from "./desk.js";
import { giveDocuments, readDocuments, type Doc } from "./documents.js";
import {
  parseTicketFile,
  planProblems,
  readPlan,
  begun,
  renderTicketFile,
  splitCriteria,
  ticketList,
  writePlan,
  type Plan,
} from "./plan-folder.js";
import { key, openDesk, plural, readSuite, schemaProblems, type PlanningDeps } from "./suite.js";
import { oneLine, plain } from "./text.js";

export interface PlanOptions {
  /** The documents that say what is wanted. */
  briefs: readonly string[];
  /** The list of repositories. */
  suite?: string;
  /** The one repository, instead of a list. */
  repo?: string;
  /** Plan as if repositories were at an earlier commit: `owner/name=commit`, or only a commit. */
  at: readonly string[];
  /** Where to write the plan. Default `plans/<name>`. */
  out?: string;
  fresh?: boolean;
}

export const CATALOG = "catalog-info.yaml";

const ReviewSchema = z.object({
  problems: z.array(
    z.object({
      kind: z.enum(["gap", "vague", "other"]).catch("other"),
      ticket: z.string().nullish(),
      criterion: z.number().int().nullish(),
      problem: z.string().min(1),
      suggestion: z.string().nullish(),
    }),
  ),
});
export type PlanProblem = z.infer<typeof ReviewSchema>["problems"][number];

const nameOf = (p: ProjectSpec): string => projectName({ forge: p.forge, path: p.path });

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

/** The suite a plan is for: from a list, or one repository by itself. */
async function suiteFor(opts: PlanOptions, env: NodeJS.ProcessEnv): Promise<[Suite, string]> {
  if (opts.repo && opts.suite) throw new Error("give --suite or --repo, not both");
  if (opts.repo) {
    const project = parseProject(opts.repo);
    // A plan is a folder of its own, so where the project's other tickets are says nothing about it.
    if (project.tickets?.kind === "files") delete project.tickets;
    const { owner, repo } = splitPath(project.path);
    const name = entityName(repo);
    const suite: Suite = {
      name,
      description: "",
      owner: entityName(owner),
      epics: name,
      repos: [
        {
          name,
          project,
          description: "",
          type: "service",
          lifecycle: "production",
          owner: entityName(owner),
          dependsOn: [],
        },
      ],
    };
    return [suite, renderCatalog(suite, "", [], env)];
  }
  const file = opts.suite ?? CATALOG;
  if (!opts.suite && !(await exists(file)))
    throw new Error(
      `say which repositories this is about: --repo owner/name for one, or --suite with a list. \`ash suite\` makes the list`,
    );
  const text = await readFile(file, "utf8");
  return [readSuite(text, file, env), text];
}

/** Which commit to plan from in each repository, by project name. */
export function pins(at: readonly string[], projects: readonly ProjectSpec[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const entry of at) {
    const i = entry.lastIndexOf("=");
    const only = projects.length === 1 ? projects[0] : undefined;
    if (i < 0 && !only) throw new Error(`say which repository: --at owner/name=${entry}`);
    const project =
      i < 0 ? only : projects.find((p) => key(p) === key(parseProject(entry.slice(0, i))));
    if (!project) throw new Error(`--at names ${entry.slice(0, i)}, which isn't on the list`);
    map.set(nameOf(project), entry.slice(i + 1));
  }
  return map;
}

/** Criteria that point at another by its number, which a tracker would link to an unrelated ticket. */
export function leaning(where: string, criteria: readonly string[]): string[] {
  return criteria.flatMap((c, i) => {
    const m = /\b(?:as|in|from|see|of|criterion|criteria) #(\d+)\b/i.exec(c);
    return m && Number(m[1]) <= criteria.length
      ? [`${where}'s criterion ${String(i + 1)} leans on #${m[1] ?? ""}: write out what it needs`]
      : [];
  });
}

/** The plan the agent left, or what is wrong with it. */
async function readDraft(
  desk: Desk,
  repos: readonly string[],
  fresh: readonly string[],
): Promise<{ value: Plan } | { problems: string[] }> {
  const problems: string[] = [];
  const epicText = plain(await desk.read("plan/epic.md")).trim();
  const heading = /^#\s+(.+)\n?/.exec(epicText);
  if (!epicText) problems.push("/ash/out/plan/epic.md is missing");
  else if (!heading) problems.push('epic.md\'s first line must be "# " and a name');
  const digest = plain(await desk.read("plan/digest.md")).trim();
  if (!digest) problems.push("/ash/out/plan/digest.md is missing");
  const tickets: Plan["tickets"] = [];
  const names = (await desk.list("plan/tickets")).filter((n) => n.endsWith(".md"));
  for (const name of names.sort((a, b) => a.localeCompare(b, "en", { numeric: true }))) {
    try {
      const t = parseTicketFile(await desk.read(`plan/tickets/${name}`), name);
      const listed = repos.find((r) => r.toLowerCase() === t.repo.toLowerCase());
      // Only the fields the agent was asked for: the rest are for people and trackers to set.
      const { id, title, dependencies, description, criteria } = t;
      const repo = listed ?? t.repo;
      problems.push(...leaning(id, criteria));
      tickets.push({ id, title, repo, dependencies, description, criteria, references: [] });
    } catch (err) {
      problems.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  problems.push(...leaning("epic.md", splitCriteria(epicText).criteria));
  if (!names.length) problems.push("there are no tickets in /ash/out/plan/tickets");
  const plan: Plan = {
    title: oneLine(heading?.[1] ?? ""),
    epic: epicText.slice(heading?.[0].length ?? 0).trim(),
    digest,
    tickets,
  };
  if (names.length) problems.push(...planProblems(plan, repos, fresh));
  return problems.length ? { problems } : { value: plan };
}

/** Gives an agent a plan to read, in the shape the planner writes. */
async function givePlan(desk: Desk, folder: string, plan: Plan): Promise<void> {
  await desk.give(`${folder}/epic.md`, `# ${plan.title}\n\n${plan.epic}\n`);
  await desk.give(`${folder}/digest.md`, `${plan.digest}\n`);
  for (const t of plan.tickets) {
    await desk.give(`${folder}/tickets/${t.id.toLowerCase()}.md`, renderTicketFile(t, ""));
  }
}

/** What the second agent found, or what is wrong with its file. */
export function readReview(text: string): { value: PlanProblem[] } | { problems: string[] } {
  if (!text.trim()) return { problems: ["/ash/out/plan-review.json is missing"] };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return { problems: [`plan-review.json isn't valid JSON: ${(err as Error).message}`] };
  }
  const parsed = ReviewSchema.safeParse(raw);
  return parsed.success
    ? { value: parsed.data.problems }
    : { problems: schemaProblems(parsed.error, "plan-review.json") };
}

const where = (p: PlanProblem): string =>
  p.ticket ? `${p.ticket}${p.criterion ? ` #${String(p.criterion)}` : ""}: ` : "";

/** A problem as a person reads it. */
const describeProblem = (p: PlanProblem): string => `${where(p)}${oneLine(p.problem)}`;

const forPlanner = (found: readonly PlanProblem[]): string =>
  [
    "Another agent compared your plan with the brief and found the problems below. Judge each one yourself. Put right what is right, in the files in `/ash/out/plan`, and leave alone what isn't. Keep the ids of tickets that stay. Ask the person only if one of these needs a decision from them.",
    "",
    ...found.map(
      (p) =>
        `- (${p.kind}) ${where(p)}${oneLine(p.problem)}${p.suggestion ? ` Suggested: ${oneLine(p.suggestion)}` : ""}`,
    ),
  ].join("\n");

/** The digest people read: the agent's summary, then what Ash knows. */
export function fullDigest(
  plan: Plan,
  open: readonly PlanProblem[],
  assumed: readonly { question: string; answer: string }[],
): string {
  return [
    `# ${plan.title}`,
    "",
    plan.digest,
    "",
    ticketList(plan),
    ...(open.length
      ? [
          "",
          "## Worth a look",
          "",
          "A second agent found these in its last look at the plan, so nobody has acted on them yet. They don't stop you.",
          "",
          ...open.map((p) => `- ${describeProblem(p)}`),
        ]
      : []),
    ...(assumed.length
      ? [
          "",
          "## Answered without you",
          "",
          "Nobody was there to ask, so Ash used the planner's own recommendation.",
          "",
          ...assumed.map((a) => `- ${a.question} **${a.answer}**`),
        ]
      : []),
  ].join("\n");
}

const briefText = (docs: readonly Doc[]): string =>
  docs.length === 1
    ? (docs[0]?.text ?? "")
    : docs.map((d) => `<!-- ${d.name} -->\n\n${d.text.trim()}`).join("\n\n");

/** A folder in `plans` that nothing else uses. */
async function freeFolder(title: string): Promise<string> {
  const base = join("plans", slug(title, 60) || "plan");
  let dir = base;
  for (let n = 2; await exists(dir); n += 1) dir = `${base}-${String(n)}`;
  return dir;
}

/** Plans a brief, and writes the plan folder. */
export async function makePlan(opts: PlanOptions, deps: PlanningDeps): Promise<boolean> {
  if (!opts.briefs.length) throw new Error("give a brief: a Markdown or text file");
  const docs = await readDocuments(opts.briefs);
  const [suite, catalog] = await suiteFor(opts, deps.env);
  if (opts.out && (await exists(opts.out)))
    throw new Error(
      `${opts.out} is there already. To change that plan, run \`ash plan change ${opts.out}\``,
    );
  return converse({
    docs,
    suite,
    catalog,
    at: opts.at,
    fresh: opts.fresh ?? false,
    ...(opts.out ? { out: opts.out } : {}),
    deps,
  });
}

/** Changes a plan that nobody has created tickets from yet. */
export async function changePlan(
  opts: { dir: string; what?: string; fresh?: boolean },
  deps: PlanningDeps,
): Promise<boolean> {
  const plan = await readPlan(opts.dir);
  if (plan.ticket ?? plan.tickets.some((t) => t.ticket))
    throw new Error(
      `tickets from ${opts.dir} have been created already, so change them in the tracker: that is where they live now`,
    );
  const started = begun(plan);
  if (started.length)
    throw new Error(
      `work on ${started.join(", ")} has started from ${opts.dir}, and changing the plan would write over it: edit the files instead`,
    );
  const catalog = await readFile(join(opts.dir, CATALOG), "utf8");
  const suite = readSuite(catalog, join(opts.dir, CATALOG), deps.env);
  const docs = await readDocuments([join(opts.dir, "brief.md")]);
  const what =
    opts.what ??
    (await deps.ask?.text("What should change?", {
      validate: (v) => (v ? undefined : "Say what should change"),
    }));
  if (!what) throw new Error("say what should change, after the plan's folder");
  return converse({
    docs,
    suite,
    catalog,
    at: [],
    fresh: opts.fresh ?? false,
    out: opts.dir,
    change: { plan, what },
    deps,
  });
}

interface Conversation {
  docs: readonly Doc[];
  suite: Suite;
  catalog: string;
  at: readonly string[];
  fresh: boolean;
  out?: string;
  change?: { plan: Plan; what: string };
  deps: PlanningDeps;
}

async function converse(c: Conversation): Promise<boolean> {
  const { deps, suite, docs } = c;
  const { say, ask } = deps;
  const projects = suite.repos.reduce<ProjectSpec[]>(
    (all, r) => (all.some((p) => key(p) === key(r.project)) ? all : [...all, r.project]),
    [],
  );
  const at = pins(c.at, projects);
  // The same brief about the same repositories carries on; anything else is another conversation.
  const about = hash(
    JSON.stringify([docs.map((d) => d.text), projects, [...at], c.out ?? "", c.change ?? null]),
  );
  const { desk, found, carriedOn, config } = await openDesk(deps, {
    id: `plan-${about.slice(0, 10)}`,
    about,
    projects,
    at,
    fresh: c.fresh,
  });
  if (carriedOn) say("Carrying on from where you stopped. Use --fresh to start again.");
  const fresh = found.filter((f) => !f.commit).map((f) => nameOf(f.project));
  if (fresh.length)
    say(
      `No code yet in ${fresh.join(", ")}: planning from ${fresh.length === 1 ? "its description" : "their descriptions"}`,
    );
  await desk.give(CATALOG, c.catalog);
  const briefs = (await giveDocuments(desk, docs)).map((d) => `\`${d}\``).join(", ");
  if (c.change) await givePlan(desk, "current", c.change.plan);
  const names = found.map((f) => nameOf(f.project));
  const values = {
    briefs,
    change_note: c.change
      ? `- There is a plan already, in \`/ash/in/current\`, which people may have edited. Keep what still holds, ids included, and change what this asks for: ${oneLine(c.change.what)}. Write the whole plan again.`
      : "",
  };

  const planner = async (next?: string): Promise<Plan> => {
    if (!next) await desk.clear("plan");
    return desk.work({
      role: "plan",
      label: "plan",
      doing: "Planning",
      prompt: "plan-feature.md",
      values,
      ...(next ? { next } : {}),
      result: () => readDraft(desk, names, fresh),
    });
  };
  /** Has a second agent read the plan, and the planner act on what it finds, up to the limit. */
  const settle = async (draft: Plan): Promise<{ plan: Plan; open: PlanProblem[] }> => {
    let plan = draft;
    for (let round = 0; ; round += 1) {
      const open = await review(desk, plan, briefs);
      say(
        open.length
          ? `The review found ${plural(open.length, "problem")}:`
          : "The review found nothing to change",
      );
      for (const p of open) say(`  ${describeProblem(p)}`);
      if (!open.length || round >= config.review.max_fix_rounds) return { plan, open };
      plan = await planner(forPlanner(open));
    }
  };

  const state = { running: false };
  const work = async (next?: string): Promise<{ plan: Plan; open: PlanProblem[] }> => {
    state.running = true;
    await desk.start(["plan", "correctness_review"]);
    // A finished draft from before is only missing its review.
    const before = desk.note("drafted") && !next ? await readDraft(desk, names, fresh) : undefined;
    const draft = before && "value" in before ? before.value : await planner(next);
    await desk.setNote("drafted", "yes");
    const settled = await settle(draft);
    await desk.stop();
    state.running = false;
    return settled;
  };

  try {
    let { plan, open } = await work();
    const out = c.out ?? (await freeFolder(plan.title));
    for (;;) {
      const assumed = desk.answers.filter((a) => !a.asked);
      const digest = fullDigest(plan, open, assumed);
      await writePlan(
        resolve(out),
        { ...plan, digest },
        {
          brief: briefText(docs),
          catalog: c.catalog,
          now: new Date(),
        },
      );
      if (ask) ask.note(digest, `Saved in ${out}`);
      else say(`${digest}\n`);
      let more = "";
      if (ask) {
        try {
          const choice = await ask.select(
            "Is the plan ready?",
            [
              { value: "ready", label: "Yes, I'll read and edit the files from here" },
              { value: "change", label: "Ask for changes" },
            ],
            "ready",
          );
          if (choice === "change")
            more = await ask.text("What should change?", {
              validate: (v) => (v ? undefined : "Say what should change"),
            });
        } catch (err) {
          // The plan is saved: stopping here loses nothing.
          if (!(err instanceof Cancelled)) throw err;
        }
      }
      if (!more) break;
      ({ plan, open } = await work(
        `The person read the plan and wants this changed:\n\n${more}\n\nPut the files in \`/ash/out/plan\` right. Keep the ids of tickets that stay.`,
      ));
    }
    await desk.finish();
    say(`The plan is in ${out}. Nothing has been created in a tracker.`);
    say(`To change it, edit the files or run: ash plan change ${out}`);
    say(`To create the epic and tickets: ash plan apply ${out}`);
    const watch = projects.map((p) => `${nameOf(p).split("@")[0] ?? ""}@files:${out}`).join(" ");
    say(`To build from the files themselves, with no tracker: ash serve --repo ${watch}`);
    return true;
  } finally {
    if (state.running) await desk.stop();
  }
}

/** Has another agent, which hasn't seen the planner's reasoning, compare the plan with the brief. */
async function review(desk: Desk, plan: Plan, briefs: string): Promise<PlanProblem[]> {
  await desk.clearInput("plan");
  await givePlan(desk, "plan", plan);
  await desk.clear("plan-review.json");
  return desk.work({
    role: "correctness_review",
    label: "review",
    doing: "Comparing the plan with the brief",
    prompt: "review-plan.md",
    values: { briefs },
    result: async () => readReview(await desk.read("plan-review.json")),
  });
}
