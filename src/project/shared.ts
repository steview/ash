/**
 * Files outside a project that it shares with others: a config to start from
 * (`extends`) and the Containerfile workers are built from (`image`). A project
 * names one by an absolute path, or one from the home folder, such as
 * `~/Code/suite/ash.yml`.
 *
 * What a project names comes from its repository, so it could point at any file
 * on the machine that runs Ash. Ash only opens those a person has allowed on
 * that machine, by giving or confirming the path in `ash init`.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

const home = (env: NodeJS.ProcessEnv): string => env.HOME ?? homedir();

/** Where Ash keeps its own files on this machine. */
export const ashHomeOf = (env: NodeJS.ProcessEnv): string =>
  env.ASH_HOME ?? join(home(env), ".ash");

/** Whether a config's path names a file outside the project. */
export const isShared = (path: string): boolean => path.startsWith("~/") || isAbsolute(path);

/** Where a shared path is on this machine. */
export const locate = (path: string, env: NodeJS.ProcessEnv = process.env): string =>
  resolve(path.startsWith("~/") ? join(home(env), path.slice(2)) : path);

const inside = (root: string, path: string): string | undefined => {
  const rest = relative(root, path);
  return rest && rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest)
    ? rest.split(sep).join("/")
    : undefined;
};

/**
 * How a config should write a path someone typed: from the project's root if it
 * is in the project, else from the home folder, so that it also works on
 * another machine laid out the same way, else in full.
 */
export function writtenPath(
  typed: string,
  cwd: string,
  root: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const path = typed.startsWith("~/") ? locate(typed, env) : resolve(cwd, typed);
  const own = inside(root, path);
  if (own) return own;
  const fromHome = inside(home(env), path);
  return fromHome ? `~/${fromHome}` : path;
}

const listFile = (ashHome: string): string => join(ashHome, "shared-files.json");

/** The shared files people have allowed on this machine, by full path. */
export async function allowedFiles(ashHome: string): Promise<Set<string>> {
  const text = await readFile(listFile(ashHome), "utf8").catch((err: unknown) => {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "[]";
    throw err;
  });
  const list: unknown = JSON.parse(text);
  return new Set(Array.isArray(list) ? list.filter((p) => typeof p === "string") : []);
}

/** Lets projects on this machine use these shared files. */
export async function allowFiles(
  paths: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const ashHome = ashHomeOf(env);
  const allowed = await allowedFiles(ashHome);
  const before = allowed.size;
  for (const p of paths) allowed.add(locate(p, env));
  if (allowed.size === before) return;
  await mkdir(ashHome, { recursive: true });
  await writeFile(listFile(ashHome), `${JSON.stringify([...allowed].sort(), null, 2)}\n`);
}

/** Why a shared file can't be used, and what to do about it. */
export class SharedFileError extends Error {
  constructor(
    message: string,
    readonly fix: string,
  ) {
    super(`${message}. To fix it, ${fix}`);
    this.name = "SharedFileError";
    this.what = message;
  }
  readonly what: string;
}

export function notAllowed(path: string, option: "--config" | "--containerfile"): SharedFileError {
  return new SharedFileError(
    `The project uses ${path}, a file outside it that hasn't been allowed on this machine`,
    `look at that file, then run \`ash init ${option} ${path}\` in the project's checkout`,
  );
}

/** A shared file's text. */
export async function readShared(
  path: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  try {
    return await readFile(locate(path, env), "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? "";
    throw new SharedFileError(
      ["ENOENT", "ENOTDIR"].includes(code)
        ? `The project uses ${path}, which isn't on this machine`
        : `The project uses ${path}, which can't be read (${code})`,
      "put the file there, or change the path in .ash/config.yml",
    );
  }
}
