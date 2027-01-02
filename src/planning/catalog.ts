/**
 * The list of a product's repositories, in the format of Backstage's software
 * catalog (`catalog-info.yaml`): the suite is a System, and each repository a
 * Component. Ash reads and writes the file itself; nobody needs Backstage.
 * https://backstage.io/docs/features/software-catalog/descriptor-format
 */

import { Document, isMap, isScalar, parseAllDocuments, YAMLMap } from "yaml";
import { AZURE_URL, azureRepositoryAt } from "../azure/address.js";
import { BITBUCKET_URL } from "../bitbucket/host.js";
import {
  parseProject,
  projectName,
  splitPath,
  ticketsName,
  type ProjectSpec,
} from "../hosts/resolve.js";

export interface SuiteRepo {
  /** The component's name, which other components' `dependsOn` use. */
  name: string;
  /** Where its code is, and where its tickets are if that isn't with the code. */
  project: ProjectSpec;
  description: string;
  type: string;
  lifecycle: string;
  owner: string;
  /** Names of the components in this suite that it uses. */
  dependsOn: string[];
}

export interface Suite {
  name: string;
  description: string;
  owner: string;
  repos: SuiteRepo[];
  /** The component whose repository epics go in. */
  epics: string;
}

const API = "backstage.io/v1alpha1";
const SOURCE = "backstage.io/source-location";
/** Annotations of Ash's own, for the two things the format has no field for. */
const EPICS = "ash-epics";
const TICKETS = "ash-tickets";

export class CatalogError extends Error {
  override name = "CatalogError";
}

/** A name the catalog format allows. */
export const isEntityName = (name: string): boolean =>
  /^[A-Za-z0-9]+([-_.][A-Za-z0-9]+)*$/.test(name) && name.length <= 63;

/** Turns text such as `Shop web` into a name the format allows. */
export const entityName = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 63)
    .replace(/^-+|-+$/g, "");

const gitlabOf = (env: NodeJS.ProcessEnv): string =>
  (env.GITLAB_URL ?? "https://gitlab.com").replace(/\/+$/, "");

/** The web address of a project's repository. */
export function repoUrl(p: ProjectSpec, env: NodeJS.ProcessEnv = process.env): string {
  if (p.forge === "azure") {
    const { owner, repo } = splitPath(p.path);
    return `${AZURE_URL}/${owner}/_git/${repo}/`;
  }
  const site = { github: "https://github.com", gitlab: gitlabOf(env), bitbucket: BITBUCKET_URL };
  return `${site[p.forge]}/${p.path}/`;
}

/** The project that a source location points into, or undefined if Ash can't use its host. */
function projectAt(location: string, env: NodeJS.ProcessEnv): ProjectSpec | undefined {
  const url = location.replace(/^url:/, "");
  const azure = azureRepositoryAt(url);
  if (azure) return { forge: "azure", path: azure };
  for (const [forge, base] of [
    ["github", "https://github.com"],
    ["gitlab", gitlabOf(env)],
    ["bitbucket", BITBUCKET_URL],
  ] as const) {
    if (!url.startsWith(`${base}/`)) continue;
    // The address may go on to a branch and folder: https://github.com/a/b/tree/main/web/
    const path = url
      .slice(base.length + 1)
      .replace(forge === "bitbucket" ? /\/src\/.*$/ : /\/(-\/)?(tree|blob)\/.*$/, "")
      .replace(/\/+$/, "")
      .replace(/\.git$/, "");
    try {
      return parseProject(`${forge}:${path}`);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

type Entity = Document;
const str = (d: Entity, path: readonly string[]): string => {
  const v: unknown = d.getIn(path);
  return typeof v === "string" || typeof v === "number" ? String(v) : "";
};
const kindOf = (d: Entity): string => str(d, ["kind"]).toLowerCase();

function parseEntities(text: string): Entity[] {
  const docs = parseAllDocuments(text);
  if (!Array.isArray(docs)) return [];
  const all = docs as Entity[];
  for (const d of all) {
    if (d.errors[0]) throw new CatalogError(d.errors[0].message);
  }
  return all.filter((d) => isMap(d.contents));
}

/** The component a `dependsOn` entry names, or undefined if it isn't a component. */
function componentRef(ref: string): string | undefined {
  const m = /^(?:(?:component):)?(?:[\w.-]+\/)?([\w.-]+)$/i.exec(ref.trim());
  return m?.[1];
}

function listAt(d: Entity, path: readonly string[]): string[] {
  const node: unknown = d.getIn(path);
  const items = (node as { items?: unknown[] } | undefined)?.items ?? [];
  return items.map((i) => (isScalar(i) ? String(i.value) : String(i)));
}

function readComponent(d: Entity, env: NodeJS.ProcessEnv): SuiteRepo {
  const name = str(d, ["metadata", "name"]);
  if (!isEntityName(name))
    throw new CatalogError(
      `"${name}" isn't a name a component can have: use letters, digits and -`,
    );
  const note = (key: string): string => str(d, ["metadata", "annotations", key]);
  const github = note("github.com/project-slug");
  const gitlab = note("gitlab.com/project-slug");
  const at = note(SOURCE);
  const found = at
    ? projectAt(at, env)
    : github
      ? projectAt(`https://github.com/${github}`, env)
      : gitlab
        ? projectAt(`${gitlabOf(env)}/${gitlab}`, env)
        : undefined;
  if (!found) {
    throw new CatalogError(
      at
        ? `${name} is at ${at}, which isn't a GitHub, GitLab, Bitbucket or Azure DevOps address Ash can use`
        : `${name} doesn't say where its code is: add the annotation ${SOURCE}, such as url:https://github.com/owner/${name}/`,
    );
  }
  const tickets = note(TICKETS);
  let project = found;
  if (tickets) {
    try {
      project = parseProject(`${projectName(found)}@${tickets}`);
      // A folder on one machine means nothing on another.
      if (project.tickets?.kind === "files") throw new Error("files");
    } catch {
      throw new CatalogError(
        `${name}'s ${TICKETS} is "${tickets}": write linear:TEAM, jira:PROJECT or azure:organisation/project`,
      );
    }
  }
  return {
    name,
    project,
    description: str(d, ["metadata", "description"]),
    type: str(d, ["spec", "type"]) || "service",
    lifecycle: str(d, ["spec", "lifecycle"]) || "production",
    owner: str(d, ["spec", "owner"]) || found.path.split("/")[0] || "",
    dependsOn: listAt(d, ["spec", "dependsOn"]).flatMap((r) => componentRef(r) ?? []),
  };
}

/** The components in catalog text, such as a repository's own file. Leaves out any Ash can't place. */
export function readComponents(text: string, env: NodeJS.ProcessEnv = process.env): SuiteRepo[] {
  return parseEntities(text)
    .filter((d) => kindOf(d) === "component")
    .flatMap((d) => {
      try {
        return [readComponent(d, env)];
      } catch {
        return [];
      }
    });
}

/** Reads a suite file. Throws a CatalogError that says what to change if it can't be used. */
export function parseCatalog(text: string, env: NodeJS.ProcessEnv = process.env): Suite {
  const docs = parseEntities(text);
  const repos = docs.filter((d) => kindOf(d) === "component").map((d) => readComponent(d, env));
  if (!repos.length) throw new CatalogError("it lists no repositories (kind: Component)");
  const seen = new Set<string>();
  for (const { name } of repos) {
    if (seen.has(name.toLowerCase())) throw new CatalogError(`${name} appears twice`);
    seen.add(name.toLowerCase());
  }
  const names = new Map(repos.map((r) => [r.name.toLowerCase(), r.name]));
  for (const r of repos) {
    // A component may use others that this file doesn't list.
    r.dependsOn = r.dependsOn.flatMap((n) => names.get(n.toLowerCase()) ?? []);
  }
  const system = docs.find((d) => kindOf(d) === "system");
  const first = repos[0]?.name ?? "";
  const wanted = system ? str(system, ["metadata", "annotations", EPICS]) : "";
  const epics = wanted ? names.get((componentRef(wanted) ?? "").toLowerCase()) : first;
  if (!epics) throw new CatalogError(`${EPICS} names ${wanted}, which the file doesn't list`);
  return {
    name: (system && str(system, ["metadata", "name"])) || first,
    description: system ? str(system, ["metadata", "description"]) : "",
    owner: (system && str(system, ["spec", "owner"])) || (repos[0]?.owner ?? ""),
    repos,
    epics,
  };
}

function set(d: Entity, path: readonly string[], value: string): void {
  if (str(d, path) !== value) d.setIn(path, value);
}

function blank(kind: string, name: string): Entity {
  return new Document({ apiVersion: API, kind, metadata: { name }, spec: {} });
}

/** Writes who a component uses, keeping entries about things the suite doesn't list. */
function setDependsOn(d: Entity, repo: SuiteRepo, listed: ReadonlySet<string>): void {
  const now = listAt(d, ["spec", "dependsOn"]);
  const others = now.filter((ref) => !listed.has((componentRef(ref) ?? "").toLowerCase()));
  const kept = now.filter((ref) =>
    repo.dependsOn.some((n) => n.toLowerCase() === componentRef(ref)?.toLowerCase()),
  );
  const added = repo.dependsOn.filter(
    (n) => !kept.some((ref) => componentRef(ref)?.toLowerCase() === n.toLowerCase()),
  );
  const next = [...others, ...kept, ...added.map((n) => `component:${n}`)];
  if ([...next].sort().join("\n") === [...now].sort().join("\n")) return;
  if (next.length) d.setIn(["spec", "dependsOn"], d.createNode(next));
  else d.deleteIn(["spec", "dependsOn"]);
}

/**
 * Writes a suite as catalog text. What is already in the file stays, comments
 * and fields Ash doesn't use included, apart from repositories the suite no
 * longer has. `own` gives repositories' own catalog files to start from.
 */
export function renderCatalog(
  suite: Suite,
  existing = "",
  own: readonly string[] = [],
  env: NodeJS.ProcessEnv = process.env,
): string {
  const docs = parseEntities(existing);
  const before = docs.filter((d) => kindOf(d) === "component");
  // Links to these are the suite's to change; links to anything else stay.
  const listed = new Set(
    [...suite.repos.map((r) => r.name), ...before.map((d) => str(d, ["metadata", "name"]))].map(
      (n) => n.toLowerCase(),
    ),
  );
  const theirs = own.flatMap(parseEntities).filter((d) => kindOf(d) === "component");
  const named = (list: readonly Entity[], name: string): Entity | undefined =>
    list.find((d) => str(d, ["metadata", "name"]).toLowerCase() === name.toLowerCase());

  const system = docs.find((d) => kindOf(d) === "system") ?? blank("System", suite.name);
  set(system, ["metadata", "name"], suite.name);
  if (suite.description) set(system, ["metadata", "description"], suite.description);
  if (suite.repos.length > 1 || str(system, ["metadata", "annotations", EPICS])) {
    annotate(system, EPICS, `component:${suite.epics}`);
  }
  set(system, ["spec", "owner"], suite.owner);

  const components = suite.repos.map((r) => {
    const d = named(before, r.name) ?? named(theirs, r.name) ?? blank("Component", r.name);
    if (r.description) set(d, ["metadata", "description"], r.description);
    const placed = str(d, ["metadata", "annotations", SOURCE]);
    // An address that goes on to a folder in the same repository is worth keeping.
    if (!placed || projectAt(placed, env)?.path !== r.project.path) {
      annotate(d, SOURCE, `url:${repoUrl(r.project, env)}`);
    }
    if (r.project.tickets) annotate(d, TICKETS, ticketsName(r.project.tickets));
    set(d, ["spec", "type"], r.type);
    set(d, ["spec", "lifecycle"], r.lifecycle);
    set(d, ["spec", "owner"], r.owner);
    set(d, ["spec", "system"], suite.name);
    setDependsOn(d, r, listed);
    return d;
  });
  const rest = docs.filter((d) => d !== system && kindOf(d) !== "component");
  return [system, ...components, ...rest]
    .map((d) => {
      return d.toString({ lineWidth: 0, directives: false }).trim();
    })
    .join("\n---\n")
    .concat("\n");
}

function annotate(d: Entity, key: string, value: string): void {
  if (str(d, ["metadata", "annotations", key]) === value) return;
  if (!isMap(d.getIn(["metadata", "annotations"])))
    d.setIn(["metadata", "annotations"], new YAMLMap());
  d.setIn(["metadata", "annotations", key], value);
}
