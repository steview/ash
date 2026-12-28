/**
 * Pictures of what a change does to a user interface. The project's own script
 * takes them, so Ash needs to know nothing about the stack: it runs the script
 * on the base and on the branch, and shows the images that differ.
 */

import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rm, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import type { Forge } from "../hosts/types.js";
import { run, type Exec } from "../util/exec.js";

/** Where the script leaves its images, inside the worker. */
export const SCREENSHOTS_DIR = "/ash/out/screenshots";

/** Most images shown from one run, and the most bytes in each. */
export const MAX_IMAGES = 20;
export const MAX_BYTES = 5 * 1024 * 1024;
/** Most left-out files named one by one. */
const MAX_SKIPPED = 5;

/** Images by file name. */
export type Images = ReadonlyMap<string, Buffer>;

export interface Collected {
  images: Images;
  /** Files left out, each with why. */
  skipped: string[];
}

/** Which images the change adds, alters, takes away and leaves alone. */
export interface Compared {
  changed: string[];
  added: string[];
  removed: string[];
  same: string[];
}

export interface ScreenshotResult extends Compared {
  /** `none` when the script ran but took nothing. */
  status: "done" | "none" | "failed";
  /** What went wrong, wholly (`failed`) or in part (`done`). */
  problems: string[];
  /** Why there is nothing to compare with, if there isn't. */
  noBefore?: string;
  /** The commit that holds the images on the forge, once they are there. */
  commit?: string;
}

const startsWith = (data: Buffer, bytes: string, at = 0): boolean =>
  data.subarray(at, at + bytes.length).equals(Buffer.from(bytes, "latin1"));

/** Whether a file's contents are the kind of image its name says. SVG is left out: it can hold scripts. */
function isImage(ext: string, data: Buffer): boolean {
  switch (ext) {
    case ".png":
      return startsWith(data, "\x89PNG\r\n\x1a\n");
    case ".jpg":
    case ".jpeg":
      return startsWith(data, "\xff\xd8\xff");
    case ".gif":
      return startsWith(data, "GIF8");
    case ".webp":
      return startsWith(data, "RIFF") && startsWith(data, "WEBP", 8);
    default:
      return false;
  }
}

/** A name that is safe in a path, a link and a table. */
const safeName = (name: string): string =>
  name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+/, "") || "image";

/**
 * Reads the images a worker left in a folder. The worker isn't trusted: a link
 * could point at any file on this machine, and these end up on the forge, so
 * only real files that hold an image count.
 */
export async function collectImages(dir: string): Promise<Collected> {
  const images = new Map<string, Buffer>();
  const skipped: string[] = [];
  const folder = await lstat(dir).catch(() => undefined);
  if (!folder?.isDirectory()) return { images, skipped };
  for (const file of (await readdir(dir)).sort()) {
    const name = safeName(file);
    const skip = (why: string): number => skipped.push(`\`${name}\` ${why}`);
    if (images.size >= MAX_IMAGES) {
      skip(`is past the limit of ${String(MAX_IMAGES)} images`);
      continue;
    }
    const data = await readRegular(join(dir, file));
    if (data === "too big") skip(`is over ${String(MAX_BYTES / 1024 / 1024)} MB`);
    else if (!data || !isImage(extname(name).toLowerCase(), data))
      skip("isn't a PNG, JPEG, GIF or WebP image");
    else if (images.has(name)) skip("has the same name as another image");
    else images.set(name, data);
  }
  const more = skipped.length - MAX_SKIPPED;
  if (more > 0) skipped.splice(MAX_SKIPPED, more, `${String(more)} more files left out`);
  return { images, skipped };
}

/** A regular file's contents, never through a link, or undefined if it isn't one. */
async function readRegular(path: string): Promise<Buffer | "too big" | undefined> {
  if (!(await lstat(path)).isFile()) return undefined;
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => undefined);
  if (!file) return undefined;
  try {
    return (await file.stat()).size > MAX_BYTES ? "too big" : await file.readFile();
  } finally {
    await file.close();
  }
}

export function compareImages(before: Images, after: Images): Compared {
  const result: Compared = { changed: [], added: [], removed: [], same: [] };
  for (const [name, data] of after) {
    const old = before.get(name);
    (!old ? result.added : old.equals(data) ? result.same : result.changed).push(name);
  }
  for (const name of before.keys()) if (!after.has(name)) result.removed.push(name);
  return result;
}

/** Writes images to a folder, replacing what it held. */
export async function saveImages(dir: string, images: Images): Promise<void> {
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  for (const [name, data] of images) await writeFile(join(dir, name), data);
}

/** Where a ticket's images are kept: not a branch, so clones, branch lists and CI never see it. */
export const screenshotsRef = (key: string): string => `refs/ash/screenshots/${key}`;

/**
 * Puts the images a pull request shows on the forge, as one commit with no
 * history, and returns it. The next push for the same ticket replaces it.
 */
export async function pushImages(
  execFn: Exec,
  dir: string,
  remote: string,
  ref: string,
  sets: { before: Images; after: Images },
): Promise<string> {
  await rm(dir, { recursive: true, force: true });
  await run(execFn, "git", ["init", "--quiet", dir]);
  const git = (...args: string[]): Promise<string> => run(execFn, "git", ["-C", dir, ...args]);
  await saveImages(join(dir, "before"), sets.before);
  await saveImages(join(dir, "after"), sets.after);
  await git("config", "user.name", "Ash");
  await git("config", "user.email", "ash@localhost");
  await git("config", "commit.gpgsign", "false");
  await git("add", "--all", "--force");
  await git("commit", "--quiet", "--message", "Screenshots for a pull request");
  await git("push", "--quiet", "--force", remote, `HEAD:${ref}`);
  return git("rev-parse", "HEAD");
}

const count = (n: number, what: string): string => (n ? [`${String(n)} ${what}`] : []).join("");

/** One line on how it went, for the log and the gate table. */
export function screenshotWords(r: ScreenshotResult): string {
  if (r.status === "failed") return `not taken: ${r.problems.join("; ")}`;
  if (r.status === "none") return "the script took none for this change";
  const parts = r.noBefore
    ? [count(r.added.length, "taken")]
    : [
        count(r.changed.length, "changed"),
        count(r.added.length, "new"),
        count(r.removed.length, "gone"),
        count(r.same.length, "the same"),
      ];
  return [parts.filter(Boolean).join(", "), ...r.problems].join("; ");
}

/** The part of the pull request's description that shows the images, or "" if there are none to show. */
export function screenshotSection(r: ScreenshotResult | undefined, forge: Forge): string {
  if (r?.status !== "done") return "";
  const { changed, added, removed, same, commit } = r;
  const names = (list: readonly string[]): string => list.map((n) => `\`${n}\``).join(", ");
  const image = (side: "before" | "after", name: string): string =>
    commit ? `![${name}, ${side}](${forge.fileUrl(commit, `${side}/${name}`)})` : "";
  const lines = ["## Screenshots", ""];
  if (r.noBefore) lines.push(`There is nothing to compare these with: ${r.noBefore}.`, "");
  if (commit) {
    for (const name of changed) {
      lines.push(`**\`${name}\`**`, "", "| Before | After |", "| --- | --- |");
      lines.push(`| ${image("before", name)} | ${image("after", name)} |`, "");
    }
    for (const name of added) {
      lines.push(`**\`${name}\`**${r.noBefore ? "" : " (new)"}`, "", image("after", name), "");
    }
  } else if (changed.length || added.length) {
    lines.push(`New or different, but not shown here: ${names([...changed, ...added])}.`, "");
  }
  if (removed.length) lines.push(`No longer taken on this branch: ${names(removed)}.`, "");
  if (!r.noBefore && !changed.length && !added.length) {
    lines.push(`Nothing looks different in ${names(same)}.`, "");
  } else if (same.length) lines.push(`Looks the same as before: ${names(same)}.`, "");
  return lines.join("\n").trimEnd();
}
