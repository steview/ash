/**
 * Reading and writing in folders that Ash shares with containers. What runs in
 * them can leave a link there, which could lead anywhere on this machine.
 */

import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rm, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";

const isMissing = (err: unknown): boolean =>
  ["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "");

/** A regular file's contents, never through a link, or undefined if it isn't one. */
export async function readRegular(
  path: string,
  maxBytes: number,
): Promise<Buffer | "too big" | undefined> {
  // Looked at first too, because opening some special files has effects or waits.
  if (!(await lstat(path).catch(() => undefined))?.isFile()) return undefined;
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const file = await open(path, flags).catch(() => undefined);
  if (!file) return undefined;
  try {
    const info = await file.stat();
    if (!info.isFile()) return undefined;
    return info.size > maxBytes ? "too big" : await file.readFile();
  } finally {
    await file.close();
  }
}

/**
 * Where a path in a checkout really is, or undefined if nothing is there.
 * Links within the checkout are fine; one that leads out of it is an error.
 */
export async function insidePath(root: string, path: string): Promise<string | undefined> {
  const top = await realpath(root);
  const real = await realpath(join(root, path)).catch((err: unknown) => {
    if (isMissing(err)) return undefined;
    throw err;
  });
  if (real !== undefined && real !== top && !real.startsWith(top + sep)) {
    throw new Error(`${path} is a link to somewhere outside the project's checkout`);
  }
  return real;
}

/** The text of a file in a checkout, or undefined if there is none. */
export async function readInside(root: string, path: string): Promise<string | undefined> {
  const real = await insidePath(root, path);
  if (real === undefined) return undefined;
  const data = await readRegular(real, Infinity);
  if (!Buffer.isBuffer(data)) throw new Error(`${path} is not a file`);
  return data.toString("utf8");
}

/** Writes a file under a folder, replacing what is there. Never writes through a link. */
export async function writeInside(
  root: string,
  path: string,
  text: string | Buffer,
): Promise<void> {
  const parts = path.split("/");
  const name = parts.pop() ?? "";
  if ([...parts, name].some((p) => ["", ".", "..", ".git"].includes(p))) {
    throw new Error(`Ash won't write to ${path}`);
  }
  let dir = root;
  for (const part of parts) {
    dir = join(dir, part);
    const info = await lstat(dir).catch(() => undefined);
    if (!info) await mkdir(dir);
    else if (!info.isDirectory()) throw new Error(`Ash won't write to ${path}: not a real folder`);
  }
  await rm(join(dir, name), { force: true });
  await writeFile(join(dir, name), text, { flag: "wx" });
}
