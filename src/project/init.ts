import { access, chmod, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isShared, locate } from "./shared.js";

/**
 * A starting point for a project's `.ash/` folder, chosen from the files at
 * the repository's root. Every stack gets the same shape: an image to work
 * in and one command that says whether the project is healthy.
 */
export interface Stack {
  name: string;
  /** Files at the root that mark this stack. */
  markers: readonly string[];
  containerfile: string;
  /** The body of `.ash/check`, after the shebang and comment. */
  check: (files: ReadonlySet<string>) => string;
}

const header = (what: string): string =>
  `# The image Ash runs this project's tickets in: ${what}.\n# Add the tools your check needs. Services such as databases go in services.yml.\n`;

export const STACKS: readonly Stack[] = [
  {
    name: "Node",
    markers: ["package.json"],
    containerfile: `${header("Node with corepack, so pnpm and Yarn work")}FROM docker.io/library/node:22-bookworm-slim\nRUN corepack enable\n`,
    check: (f) =>
      f.has("pnpm-lock.yaml")
        ? "pnpm install --frozen-lockfile\npnpm test"
        : f.has("yarn.lock")
          ? "yarn install --immutable\nyarn test"
          : "npm ci\nnpm test",
  },
  {
    name: "Python",
    markers: ["pyproject.toml", "requirements.txt"],
    containerfile: `${header("Python")}FROM docker.io/library/python:3.13-slim\n`,
    check: (f) =>
      f.has("requirements.txt")
        ? "python -m pip install --quiet --user -r requirements.txt\npython -m pytest"
        : "python -m pip install --quiet --user -e .\npython -m pytest",
  },
  {
    name: "Go",
    markers: ["go.mod"],
    containerfile: `${header("Go")}FROM docker.io/library/golang:1.24-bookworm\n`,
    check: () => "go vet ./...\ngo test ./...",
  },
  {
    name: "Rust",
    markers: ["Cargo.toml"],
    containerfile: `${header("Rust with rustfmt and Clippy")}FROM docker.io/library/rust:1-slim\nRUN rustup component add rustfmt clippy\n`,
    check: () => "cargo fmt --check\ncargo clippy --all-targets -- -D warnings\ncargo test",
  },
  {
    name: "Ruby",
    markers: ["Gemfile"],
    containerfile: `${header("Ruby")}FROM docker.io/library/ruby:3.4-slim\n`,
    check: (f) =>
      f.has("spec") ? "bundle install\nbundle exec rspec" : "bundle install\nbundle exec rake test",
  },
];

const UNKNOWN: Stack = {
  name: "unknown",
  markers: [],
  containerfile: `${header("start from the image your project builds and tests in")}FROM docker.io/library/debian:trixie-slim\n`,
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
export const defaultCheck = (stack: Stack, files: ReadonlySet<string>): string =>
  stack.check(files).replaceAll("\n", " && ");

/** The stacks whose marker files are at the root, best guess first. */
export function detectStacks(files: ReadonlySet<string>): Stack[] {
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
  files: ReadonlySet<string>,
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
        : stack.containerfile,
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
