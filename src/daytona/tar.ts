/**
 * Packs files for a sandbox. Ash writes the archive itself, because the `tar`
 * of each system adds its own extras, and because the files must belong to
 * the worker's user there, whoever they belong to here.
 */

import { lstat, readdir, readFile, readlink } from "node:fs/promises";
import { join } from "node:path";

export interface Entry {
  /** Its path in the folder, with `/`. The folder itself is `.`. */
  path: string;
  type: "file" | "dir" | "link";
  mode: number;
  size: number;
  /** Where a link points. */
  link: string;
  /** Changes whenever the file does. */
  mark: string;
}

const isMissing = (err: unknown): boolean =>
  ["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "");

/** Everything in a folder, parents first. Leaves out what is neither a file, a folder nor a link. */
export async function listFolder(root: string): Promise<Entry[]> {
  const found: Entry[] = [];
  const visit = async (path: string): Promise<void> => {
    const at = join(root, path);
    const info = await lstat(at).catch((err: unknown) => {
      if (isMissing(err) && path !== ".") return undefined;
      throw err;
    });
    if (!info) return;
    const type = info.isFile()
      ? "file"
      : info.isDirectory()
        ? "dir"
        : info.isSymbolicLink()
          ? "link"
          : undefined;
    if (!type) return;
    const link = type === "link" ? await readlink(at) : "";
    const mode = info.mode & 0o7777;
    const mark =
      type === "file"
        ? [mode, info.size, info.mtimeMs, info.ctimeMs, info.ino].join(" ")
        : `${type} ${String(mode)} ${link}`;
    found.push({ path, type, mode, size: info.size, link, mark });
    if (type !== "dir") return;
    for (const name of (await readdir(at)).sort())
      await visit(path === "." ? name : `${path}/${name}`);
  };
  await visit(".");
  return found;
}

const BLOCK = 512;
const padding = (size: number): Buffer => Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK);

interface Head {
  name: string;
  link: string;
  type: string;
  mode: number;
  size: number;
  uid: number;
  gid: number;
}

function header(h: Head): Buffer {
  const b = Buffer.alloc(BLOCK);
  const octal = (n: number, at: number, width: number): void => {
    const text = n.toString(8);
    // GNU's way to write what doesn't fit in octal, for files of 8 GB and more.
    if (text.length < width) b.write(text.padStart(width - 1, "0"), at, "latin1");
    else {
      b.writeBigUInt64BE(BigInt(n), at + width - 8);
      b.writeUInt8(0x80, at);
    }
  };
  b.write(h.name, 0, 100, "utf8");
  octal(h.mode, 100, 8);
  octal(h.uid, 108, 8);
  octal(h.gid, 116, 8);
  octal(h.size, 124, 12);
  octal(0, 136, 12);
  b.fill(" ", 148, 156);
  b.write(h.type, 156, "latin1");
  b.write(h.link, 157, 100, "utf8");
  b.write("ustar  \0", 257, "latin1");
  let sum = 0;
  for (const byte of b) sum += byte;
  b.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  return b;
}

/** An entry that carries a name too long for the next one's header, as GNU tar writes it. */
function longName(type: "L" | "K", text: string): Buffer[] {
  const data = Buffer.from(`${text}\0`);
  if (data.length <= 100) return [];
  const head = header({
    name: "././@LongLink",
    link: "",
    type,
    mode: 0o644,
    size: data.length,
    uid: 0,
    gid: 0,
  });
  return [head, data, padding(data.length)];
}

const TYPES = { file: "0", dir: "5", link: "2" } as const;

/** The entries as a tar archive, piece by piece. A file that has gone since it was listed is left out. */
export async function* pack(
  root: string,
  entries: readonly Entry[],
  owner: { uid: number; gid: number },
): AsyncGenerator<Buffer> {
  for (const e of entries) {
    const data =
      e.type === "file"
        ? await readFile(join(root, e.path)).catch((err: unknown) => {
            if (isMissing(err)) return undefined;
            throw err;
          })
        : Buffer.alloc(0);
    if (!data) continue;
    const name = e.type === "dir" ? `${e.path}/` : e.path;
    yield* longName("K", e.link);
    yield* longName("L", name);
    const { mode, link } = e;
    yield header({ name, link, type: TYPES[e.type], mode, size: data.length, ...owner });
    yield data;
    yield padding(data.length);
  }
  yield Buffer.alloc(BLOCK * 2);
}
