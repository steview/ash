import { access, chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isShared, locate } from "./shared.js";

/** What is at a repository's root: each name, with the text of the files that `READ` lists. */
export type RootFiles = ReadonlyMap<string, string>;

/** Compose files, in the order Docker looks for them. */
export const COMPOSE_FILES = [
  "compose.yaml",
  "compose.yml",
  "docker-compose.yaml",
  "docker-compose.yml",
] as const;

const READ: ReadonlySet<string> = new Set([
  ...COMPOSE_FILES,
  ".node-version",
  ".nvmrc",
  ".python-version",
  "package.json",
  "pyproject.toml",
]);

export async function rootFiles(dir: string): Promise<RootFiles> {
  const names = await readdir(dir);
  return new Map(
    await Promise.all(
      names.map(async (name) => {
        const text = READ.has(name) ? await readFile(join(dir, name), "utf8").catch(() => "") : "";
        return [name, text] as const;
      }),
    ),
  );
}

/**
 * A starting point for a project's `.ash/` folder, chosen from the files at
 * the repository's root. Every stack gets the same shape: an image to work
 * in and one command that says whether the project is healthy.
 */
export interface Stack {
  name: string;
  /** Files at the root that mark this stack. */
  markers: readonly string[];
  containerfile: (files: RootFiles) => string;
  /** The body of `.ash/check`, after the shebang and comment. */
  check: (files: RootFiles) => string;
}

const header = (what: string): string =>
  `# The image Ash runs this project's tickets in: ${what}.\n# Add the tools your check needs. Services such as databases go in services.yml.\n`;

/** The first version that a version file names, such as 24 in `v24.1.0`. */
const versionIn = (files: RootFiles, names: readonly string[], shape: RegExp): string | undefined =>
  names.flatMap((n) => shape.exec(files.get(n)?.trim() ?? "")?.[1] ?? [])[0];

function nodeContainerfile(files: RootFiles): string {
  const version = versionIn(files, [".nvmrc", ".node-version"], /^v?(\d+)/) ?? "22";
  // Node stopped bringing corepack in version 25.
  const install = Number(version) >= 25 ? "npm install --global corepack && " : "";
  return `${header("Node with corepack, so pnpm and Yarn work")}FROM docker.io/library/node:${version}-bookworm-slim\nRUN ${install}corepack enable\n`;
}

/** What `npm init` writes in place of a test. */
const NO_TEST = "no test specified";

function nodeCheck(files: RootFiles): string {
  let pkg: { scripts?: Record<string, string>; workspaces?: unknown } = {};
  try {
    pkg = JSON.parse(files.get("package.json") ?? "") as typeof pkg;
  } catch {
    // Not one that can be read, so only the usual command is left.
  }
  const [install, tool, everywhere] = files.has("pnpm-lock.yaml")
    ? ["pnpm install --frozen-lockfile", "pnpm", "pnpm --recursive test"]
    : files.has("yarn.lock")
      ? ["yarn install --immutable", "yarn", undefined]
      : [
          files.has("package-lock.json") ? "npm ci" : "npm install --no-package-lock",
          "npm",
          "npm test --workspaces --if-present",
        ];
  const scripts = pkg.scripts ?? {};
  const has = (name: string): boolean => !!scripts[name] && !scripts[name].includes(NO_TEST);
  const names = has("check") ? ["check"] : ["lint", "typecheck", "build", "test"].filter(has);
  const commands = names.map((n) => (n === "test" ? `${tool} test` : `${tool} run ${n}`));
  // The packages of a workspace can have tests that nothing at the root runs.
  const workspace = files.has("pnpm-workspace.yaml") || pkg.workspaces !== undefined;
  if (!has("check") && !has("test"))
    commands.push((workspace ? everywhere : undefined) ?? `${tool} test`);
  return [install, ...commands].join("\n");
}

/** Whether a table of a TOML file has a key, without reading the rest of it. */
function tomlHas(text: string, table: string, key: string): boolean {
  let inside = false;
  for (const line of text.split("\n").map((l) => l.trim())) {
    if (/^\[.*\]$/.test(line)) inside = line === `[${table}]`;
    else if (inside && line.split("=")[0]?.trim() === key) return true;
  }
  return false;
}

function pythonContainerfile(files: RootFiles): string {
  const version = versionIn(files, [".python-version"], /^(3\.\d+)/) ?? "3.13";
  const from = `FROM docker.io/library/python:${version}-slim\n`;
  return files.has("uv.lock")
    ? `${header("Python with uv")}${from}RUN pip install --no-cache-dir uv\n`
    : `${header("Python")}${from}`;
}

function pythonCheck(files: RootFiles): string {
  if (files.has("uv.lock")) return "uv sync --locked\nuv run --locked pytest";
  const project = files.get("pyproject.toml") ?? "";
  const names = ["dev", "test", "tests"];
  const extra = names.find((n) => tomlHas(project, "project.optional-dependencies", n));
  const group = names.find((n) => tomlHas(project, "dependency-groups", n));
  const lists = ["requirements.txt", "requirements-dev.txt"].filter((f) => files.has(f));
  const what = [
    ...(lists.length ? lists.map((f) => `-r ${f}`) : [extra ? `-e ".[${extra}]"` : "-e ."]),
    ...(group ? [`--group ${group}`] : []),
  ];
  return `python -m pip install --quiet --user ${what.join(" ")}\npython -m pytest`;
}

export const STACKS: readonly Stack[] = [
  {
    name: "Node",
    markers: ["package.json"],
    containerfile: nodeContainerfile,
    check: nodeCheck,
  },
  {
    name: "Python",
    markers: ["pyproject.toml", "requirements.txt"],
    containerfile: pythonContainerfile,
    check: pythonCheck,
  },
  {
    name: "Go",
    markers: ["go.mod"],
    containerfile: () => `${header("Go")}FROM docker.io/library/golang:1.24-bookworm\n`,
    check: () => "go vet ./...\ngo test ./...",
  },
  {
    name: "Rust",
    markers: ["Cargo.toml"],
    containerfile: () =>
      `${header("Rust with rustfmt and Clippy")}FROM docker.io/library/rust:1-slim\nRUN rustup component add rustfmt clippy\n`,
    check: () => "cargo fmt --check\ncargo clippy --all-targets -- -D warnings\ncargo test",
  },
  {
    name: "Ruby",
    markers: ["Gemfile"],
    containerfile: () => `${header("Ruby")}FROM docker.io/library/ruby:3.4-slim\n`,
    check: (f) =>
      f.has("spec") ? "bundle install\nbundle exec rspec" : "bundle install\nbundle exec rake test",
  },
];

const UNKNOWN: Stack = {
  name: "unknown",
  markers: [],
  containerfile: () =>
    `${header("start from the image your project builds and tests in")}FROM docker.io/library/debian:trixie-slim\n`,
  check: () => 'echo "Edit .ash/check to build and test this project." >&2\nexit 1',
};

/** A new project's `.ash/config.yml`, before anyone changes a setting. */
export const CONFIG_TEMPLATE =
  '# Only the settings this project changes from Ash\'s defaults.\n# `ash doctor` prints every setting in effect.\n#\n# plan_review: true\n# commits:\n#   name: Your Name\n#   email: you@example.com\n# pulls:\n#   branch: ash/{key}-{slug}\n#   title: "({ticket}) {title}"\n# agent:\n#   model: sonnet\n# review:\n#   max_fix_rounds: 2\n# caches:\n#   - /root/.cache\n';

const CONFIG = ".ash/config.yml";

/** The top of a config that several projects share. */
export const SHARED_HEADER =
  "# Ash settings that several projects share. A project uses them by naming this\n# file as `extends` in its own .ash/config.yml, where anything it sets wins.\n# A change here applies to all of them from their next run.\n";

/** The top of the config of a project that extends a shared one. */
export const EXTENDS_HEADER =
  "# This project starts from the shared settings in the file named here.\n# Anything set below wins over them. `ash doctor` prints every setting in effect.\n";

/** The check Ash suggests for a stack, on one line. */
export const defaultCheck = (stack: Stack, files: RootFiles): string =>
  stack.check(files).replaceAll("\n", " && ");

/** The stacks whose marker files are at the root, best guess first. */
export function detectStacks(files: Pick<RootFiles, "has">): Stack[] {
  return STACKS.filter((s) => s.markers.some((m) => files.has(m)));
}

export interface InitResult {
  stack: string;
  /** Other stacks found, which the generated files don't cover. */
  others: string[];
  written: string[];
  kept: string[];
}

/** What someone chose for the files, in place of what the stack suggests. */
export interface InitFiles {
  /** The body of `.ash/check`. */
  check?: string;
  /** The image a new Containerfile starts from. */
  baseImage?: string;
  /** Where the Containerfile is, as the config names it. Default `.ash/Containerfile`. */
  image?: string;
  /** A new config for several projects to share. One that is there is kept. */
  sharedConfig?: { path: string; text: string };
  /** The text of `.ash/config.yml`. Unlike the others, it replaces a file that is there. */
  config?: string;
}

/**
 * Writes the Containerfile, `.ash/check` and `.ash/config.yml` for a checkout,
 * and the shared config if there is a new one. A file that is already there is
 * kept, unless `own.config` changes it.
 */
export async function initProject(
  dir: string,
  files: RootFiles,
  own: InitFiles = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<InitResult> {
  const found = detectStacks(files);
  const stack = found[0] ?? UNKNOWN;
  const plan: [string, string, number][] = [
    [
      own.image ?? ".ash/Containerfile",
      own.baseImage
        ? `${header("add the tools your check needs")}FROM ${own.baseImage}\n`
        : stack.containerfile(files),
      0o644,
    ],
    [
      ".ash/check",
      `#!/bin/sh\n# Ash runs this from the repository root to decide whether the project is healthy.\n# It must exit 0 on a healthy project. Keep it the same as your CI.\nset -eu\n${own.check ?? stack.check(files)}\n`,
      0o755,
    ],
    ...(own.sharedConfig
      ? [[own.sharedConfig.path, own.sharedConfig.text, 0o644] as [string, string, number]]
      : []),
    [CONFIG, own.config ?? CONFIG_TEMPLATE, 0o644],
  ];
  const written: string[] = [];
  const kept: string[] = [];
  for (const [name, text, mode] of plan) {
    const path = isShared(name) ? locate(name, env) : join(dir, name);
    if ((await exists(path)) && !(name === CONFIG && own.config !== undefined)) {
      kept.push(name);
      continue;
    }
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text, { mode });
    await chmod(path, mode);
    written.push(name);
  }
  return { stack: stack.name, others: found.slice(1).map((s) => s.name), written, kept };
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}
