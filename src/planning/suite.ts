/** `ash suite`: works out a product's repositories with a person, and writes them down. */

import type { Trackers } from "./apply.js";
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { azureProject } from "../azure/address.js";
import { hash } from "../docker/images.js";
import { parseProject, projectName, type ProjectSpec, type TicketsIn } from "../hosts/resolve.js";
import type { AgentSettings, Config } from "../project/config.js";
import type { Prompter } from "../project/prompter.js";
import type { Exec } from "../util/exec.js";
import {
  CatalogError,
  entityName,
  isEntityName,
  parseCatalog,
  readComponents,
  renderCatalog,
  type Suite,
  type SuiteRepo,
} from "./catalog.js";
import { Desk, savedNotes } from "./desk.js";
import { giveDocuments, readDocuments } from "./documents.js";
import {
  checkOut,
  connector,
  fileIn,
  findRepos,
  offerRepos,
  planningConfig,
  type Connect,
  type Found,
} from "./repos.js";
import { oneLine } from "./text.js";

export interface SuiteOptions {
  /** The catalog file to write, and to start from if it is there. */
  file: string;
  /** What to build, or what to change. */
  idea?: string;
  /** Documents to read. */
  from: readonly string[];
  /** Repositories there are already. */
  repos: readonly string[];
  /** Where new repositories go, such as `acme`, `gitlab:acme/shop`, `bitbucket:acme` or `azure:acme/shop`. */
  owner?: string | undefined;
  /** Where tickets go for repositories that don't say yet, when that isn't with their code. */
  tickets?: TicketsIn;
  /** Forget an earlier conversation that didn't finish. */
  fresh?: boolean;
}

export interface PlanningDeps {
  exec: Exec;
  env: NodeJS.ProcessEnv;
  say: (line: string) => void;
  /** Without it, nobody is there: Ash takes the recommended answers. */
  ask?: Prompter | undefined;
  agentOverride?: Partial<AgentSettings>;
  sandbox?: "docker" | "podman" | undefined;
  echo?: boolean;
  /** How to sign in to a code host. Tests put their own here. */
  connect?: Connect;
  /** Signs in to the trackers that tickets are created in. */
  trackers?: Trackers;
}

export const ashHomeFrom = (env: NodeJS.ProcessEnv): string =>
  env.ASH_HOME ?? join(homedir(), ".ash");

const CATALOG_FILES = ["catalog-info.yaml", "catalog-info.yml"];

const word = z.string().trim().min(1);
const ProposalSchema = z.object({
  name: word,
  description: z.string().default(""),
  epics: z.string().optional(),
  repositories: z
    .array(
      z.object({
        name: word,
        repository: z.string().nullish(),
        description: word,
        type: word.default("service"),
        lifecycle: word.default("experimental"),
        dependsOn: z.array(z.string()).default([]),
        why: z.string().default(""),
      }),
    )
    .min(1, "it needs at least one"),
});
type Proposal = z.infer<typeof ProposalSchema>;

/** What a schema found wrong, in one line for each. */
export function schemaProblems(err: z.ZodError, file: string): string[] {
  return err.issues.map((i) => `${file}: ${i.path.join(".") || "the whole file"}: ${i.message}`);
}

/** Reads the agent's proposal, or says what is wrong with it. */
export function readProposal(
  text: string,
  known: readonly ProjectSpec[],
): { value: Proposal } | { problems: string[] } {
  if (!text.trim()) return { problems: ["/ash/out/suite.json is missing"] };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return { problems: [`suite.json isn't valid JSON: ${(err as Error).message}`] };
  }
  const parsed = ProposalSchema.safeParse(raw);
  if (!parsed.success) return { problems: schemaProblems(parsed.error, "suite.json") };
  const p = parsed.data;
  const problems: string[] = [];
  const names = p.repositories.map((r) => r.name);
  for (const n of [p.name, ...names]) {
    if (!isEntityName(n)) problems.push(`"${n}" isn't a usable name: write "${entityName(n)}"`);
  }
  for (const n of names.filter((x, i) => names.indexOf(x) !== i)) {
    problems.push(`${n} is listed twice`);
  }
  const listed = new Set(known.map((k) => key(k)));
  for (const r of p.repositories) {
    for (const d of r.dependsOn) {
      if (!names.includes(d)) problems.push(`${r.name} depends on ${d}, which isn't on the list`);
      if (d === r.name) problems.push(`${r.name} depends on itself`);
    }
    if (r.repository && !listed.has(keyOf(r.repository))) {
      problems.push(
        `${r.repository} isn't in repositories.md: for a new repository, leave "repository" out`,
      );
    }
  }
  if (p.epics && !names.includes(p.epics))
    problems.push(`epics names ${p.epics}, which isn't on the list`);
  return problems.length ? { problems } : { value: p };
}

/** What makes two names the same repository. */
export const key = (p: Pick<ProjectSpec, "forge" | "path">): string =>
  `${p.forge}:${p.path}`.toLowerCase();
const keyOf = (text: string): string => {
  try {
    return key(parseProject(text));
  } catch {
    return "";
  }
};

/** Where new repositories go: `acme`, or `gitlab:acme/shop`. */
export function parseOwner(text: string): { forge: ProjectSpec["forge"]; owner: string } {
  const azure = azureProject(/^azure:(.+)$/.exec(text.trim())?.[1] ?? "");
  if (azure) return { forge: "azure", owner: azure };
  const m = /^(?:(github|gitlab|bitbucket):)?([\w.-]+(?:\/[\w.-]+)*)$/.exec(text.trim());
  const forge = (m?.[1] ?? "github") as ProjectSpec["forge"];
  if (!m?.[2] || (forge !== "gitlab" && m[2].includes("/")))
    throw new Error(
      `expected an account such as acme, gitlab:group, bitbucket:workspace or azure:organisation/project, got "${text}"`,
    );
  return { forge, owner: m[2] };
}

const ownerOf = (p: ProjectSpec): string =>
  `${p.forge === "github" ? "" : `${p.forge}:`}${p.path.slice(0, p.path.lastIndexOf("/"))}`;

/** Describes the repositories for the agent, or says there are none. */
export function describeRepos(found: readonly Found[]): string {
  return [
    "# The repositories",
    "",
    ...found.map((f) => {
      const name = projectName({ forge: f.project.forge, path: f.project.path });
      if (!f.mirror) return `- \`${name}\`: doesn't exist yet`;
      if (!f.commit) return `- \`${name}\`: exists, but nothing has been committed to it`;
      return `- \`${name}\`: in \`/workspace/${f.folder}\``;
    }),
    "",
  ].join("\n");
}

/** Signs in, finds the repositories, and opens a conversation about them. */
export async function openDesk(
  deps: PlanningDeps,
  opts: {
    id: string;
    about: string;
    projects: readonly ProjectSpec[];
    at?: ReadonlyMap<string, string>;
    fresh?: boolean | undefined;
  },
): Promise<{ desk: Desk; found: Found[]; carriedOn: boolean; config: Config; connect: Connect }> {
  const { exec, env, say } = deps;
  const ashHome = ashHomeFrom(env);
  const connect = deps.connect ?? connector(exec, env);
  const folder = join(ashHome, "planning", opts.id);
  const found = await findRepos(opts.projects, connect, ashHome, say, opts.at);
  const scratch = join(ashHome, "planning", `${opts.id}-config`);
  const config = {
    ...(await planningConfig(found, exec, ashHome, scratch, say)),
    ...(deps.sandbox ? { sandbox: deps.sandbox } : {}),
  };
  const desk = new Desk(folder, opts.id, {
    exec,
    env,
    config,
    log: say,
    ask: deps.ask,
    ...(deps.agentOverride ? { agentOverride: deps.agentOverride } : {}),
    echo: deps.echo ?? false,
  });
  const carriedOn = await desk.open(opts.about, opts.fresh);
  if (!carriedOn) await checkOut(found, desk.workspace, exec);
  await desk.ready();
  await desk.give("repositories.md", describeRepos(found));
  return { desk, found, carriedOn, config, connect };
}

/** Works out the suite, shows it, and saves it if the person agrees. False if they stopped. */
export async function makeSuite(opts: SuiteOptions, deps: PlanningDeps): Promise<boolean> {
  const { env, say, ask } = deps;
  const file = resolve(opts.file);
  const existingText = await readFile(file, "utf8").catch((err: unknown) => {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw err;
  });
  const existing = existingText.trim() ? readSuite(existingText, opts.file, env) : undefined;
  const docs = await readDocuments(opts.from);
  const given = opts.repos.map(parseProject);
  const projects: ProjectSpec[] = [];
  for (const p of [...given, ...(existing?.repos.map((r) => r.project) ?? [])]) {
    if (!projects.some((q) => key(q) === key(p))) projects.push(p);
  }

  const id = `suite-${hash(file).slice(0, 10)}`;
  const about = hash(JSON.stringify([opts.idea ?? "", docs, projects, existingText]));
  const saved = opts.fresh
    ? undefined
    : await savedNotes(join(ashHomeFrom(env), "planning", id), about);
  let idea = saved?.idea ?? opts.idea ?? "";
  // Leaving --idea out carries on with the one from before.
  if (saved) say("Carrying on from where you stopped. Use --fresh to start again.");
  else if (!idea && !docs.length && !given.length) {
    if (!ask) throw new Error("say what to build: give --idea, --from with a document, or --repo");
    idea = await ask.text(existing ? "What should change?" : "What do you want to build?", {
      placeholder: existing
        ? "such as: add a mobile app"
        : "such as: a shop that sells mugs, with a website and a warehouse app",
      validate: (v) => (v ? undefined : "Say a little about it"),
    });
  }

  const room = await openDesk(deps, { id, about, projects, fresh: !saved });
  const { desk, found, connect } = room;
  await desk.setNote("idea", idea);
  const own = await Promise.all(
    found.map(async (f) => {
      for (const name of CATALOG_FILES) {
        const text = await fileIn(f, name, deps.exec);
        if (text) return text;
      }
      return "";
    }),
  );
  const documents = await giveDocuments(desk, docs);
  if (idea) await desk.give("idea.md", `${idea}\n`);
  if (existingText) await desk.give("current.yaml", existingText);
  const values = {
    idea_note: idea ? "What the person wants, in their own words, is in `/ash/in/idea.md`." : "",
    documents_note: documents.length
      ? `They gave you ${documents.length === 1 ? "a document" : "documents"} to read: ${documents.map((d) => `\`${d}\``).join(", ")}.`
      : "",
    repositories_note: found.length
      ? "The repositories they have or named are listed in `/ash/in/repositories.md`, and checked out side by side in `/workspace`. A `catalog-info.yaml` in one says what its own team wrote about it: start from that."
      : "There are no repositories yet.",
    existing_note: existing
      ? "The list as it stands is in `/ash/in/current.yaml`. Keep what still holds, and change only what needs to change."
      : "",
  };

  const theirs = own.flatMap((text) => {
    try {
      return readComponents(text, env);
    } catch {
      return [];
    }
  });
  let next: string | undefined;
  let running = false;
  try {
    for (;;) {
      const ready = readProposal(desk.note("proposal") ?? "", projects);
      let proposal: Proposal;
      if ("value" in ready) proposal = ready.value;
      else {
        running = true;
        await desk.start(["plan"]);
        proposal = await desk.work({
          role: "plan",
          label: "suite",
          doing: "Working out the repositories",
          prompt: "suite.md",
          values,
          ...(next ? { next } : {}),
          result: async () => readProposal(await desk.read("suite.json"), projects),
        });
        await desk.setNote("proposal", JSON.stringify(proposal));
        await desk.stop();
        running = false;
      }
      const suite = await complete(proposal, { opts, ask, projects, found, existing, theirs });
      const missing = suite.repos.filter(
        (r) => !found.some((f) => f.mirror && key(f.project) === key(r.project)),
      );
      const shown = showSuite(suite, proposal, missing, existing);
      if (ask) ask.note(shown, `${suite.name}: ${plural(suite.repos.length, "repository")}`);
      else say(shown);
      const choice = ask
        ? await ask.select(
            `Save this to ${opts.file}?`,
            [
              { value: "save", label: "Save it" },
              { value: "change", label: "Ask for changes" },
              { value: "stop", label: "Stop without saving" },
            ],
            "save",
          )
        : "save";
      if (choice === "stop") {
        say("Nothing was saved. Run the same command to come back to this.");
        return false;
      }
      if (choice === "change" && ask) {
        const change = await ask.text("What should change?", {
          validate: (v) => (v ? undefined : "Say what should change"),
        });
        await desk.setNote("proposal", "");
        next = `The person looked at your list and wants this changed:\n\n${change}\n\nWrite \`/ash/out/suite.json\` again, in full.`;
        continue;
      }
      await writeFile(file, renderCatalog(suite, existingText, own, env));
      say(`Saved ${opts.file}. You can edit it: running this again keeps what you change.`);
      const left = await offerRepos(
        missing.map((r) => ({ project: r.project, description: r.description })),
        connect,
        say,
        ask,
      );
      say(`Next, plan a piece of work: ash plan --suite ${opts.file} brief.md`);
      if (left.length)
        say("You can plan without them. They must exist before Ash creates tickets in them.");
      await desk.finish();
      return true;
    }
  } finally {
    if (running) await desk.stop();
  }
}

export function readSuite(text: string, name: string, env: NodeJS.ProcessEnv): Suite {
  try {
    return parseCatalog(text, env);
  } catch (err) {
    if (err instanceof CatalogError) throw new Error(`${name}: ${err.message}`, { cause: err });
    throw err;
  }
}

export const plural = (n: number, noun: string): string =>
  `${String(n)} ${n === 1 ? noun : noun.endsWith("y") ? `${noun.slice(0, -1)}ies` : `${noun}s`}`;

/** Adds what the agent doesn't decide: addresses, owners and trackers. */
async function complete(
  proposal: Proposal,
  from: {
    opts: SuiteOptions;
    ask: Prompter | undefined;
    projects: readonly ProjectSpec[];
    found: readonly Found[];
    existing: Suite | undefined;
    theirs: readonly SuiteRepo[];
  },
): Promise<Suite> {
  const { opts, projects, existing, theirs } = from;
  let home = opts.owner;
  if (!home && proposal.repositories.some((r) => !r.repository)) {
    const owners = [...new Set(projects.map(ownerOf))];
    if (owners.length === 1) home = owners[0];
    else if (from.ask) {
      home = await from.ask.text("Which account or organisation will new repositories be in?", {
        placeholder: "such as acme, gitlab:acme/shop, bitbucket:acme or azure:acme/shop",
        validate: (v) => {
          try {
            parseOwner(v);
            return undefined;
          } catch (err) {
            return (err as Error).message;
          }
        },
      });
      // Asked once: a changed proposal goes to the same place.
      opts.owner = home;
    } else
      throw new Error("say where new repositories go: run it again with --owner, such as acme");
  }
  const repos = proposal.repositories.map((r): SuiteRepo => {
    let project = projects.find((p) => r.repository && key(p) === keyOf(r.repository));
    if (!project) {
      const { forge, owner } = parseOwner(home ?? "");
      project = { forge, path: `${owner}/${r.name}` };
      const taken = projects.find((p) => key(p) === key(project as ProjectSpec));
      if (taken) project = taken;
    }
    const before =
      existing?.repos.find((x) => key(x.project) === key(project)) ??
      theirs.find((x) => key(x.project) === key(project));
    const tickets = project.tickets ?? before?.project.tickets ?? opts.tickets;
    return {
      name: r.name,
      project: { ...project, ...(tickets ? { tickets } : {}) },
      description: oneLine(r.description),
      type: oneLine(r.type),
      lifecycle: oneLine(r.lifecycle),
      owner: before?.owner ?? entityName(project.path.split("/")[0] ?? ""),
      dependsOn: r.dependsOn,
    };
  });
  return {
    name: proposal.name,
    description: oneLine(proposal.description),
    owner: existing?.owner ?? repos[0]?.owner ?? "",
    repos,
    epics: proposal.epics ?? existing?.epics ?? repos[0]?.name ?? "",
  };
}

/** The list as a person reads it before it is saved. */
export function showSuite(
  suite: Suite,
  proposal: Proposal,
  missing: readonly SuiteRepo[],
  existing: Suite | undefined,
): string {
  const lines: string[] = [];
  if (suite.description) lines.push(suite.description, "");
  for (const r of suite.repos) {
    const why = oneLine(proposal.repositories.find((p) => p.name === r.name)?.why ?? "");
    lines.push(
      `${projectName(r.project)}${missing.includes(r) ? " (doesn't exist yet)" : ""}`,
      `  ${r.description}`,
      ...(r.dependsOn.length ? [`  Uses ${r.dependsOn.join(", ")}`] : []),
      ...(why && suite.repos.length > 1 ? [`  Why it's separate: ${why}`] : []),
    );
  }
  const gone = existing?.repos.filter(
    (r) => !suite.repos.some((x) => key(x.project) === key(r.project)),
  );
  if (gone?.length)
    lines.push("", `No longer listed: ${gone.map((r) => projectName(r.project)).join(", ")}`);
  if (suite.repos.length > 1)
    lines.push("", `Work that spans several is tracked in ${suite.epics}.`);
  return lines.join("\n");
}
