/** The documents a person gives planning to read. */

import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import type { Desk } from "./desk.js";

export interface Doc {
  name: string;
  text: string;
}

/** Reads Markdown or plain text. Anything else is an error that says so. */
export async function readDocuments(paths: readonly string[]): Promise<Doc[]> {
  return Promise.all(
    paths.map(async (path) => {
      const data = await readFile(path).catch((err: unknown) => {
        throw new Error(`can't read ${path}: ${err instanceof Error ? err.message : String(err)}`);
      });
      if (data.includes(0) || data.subarray(0, 5).toString("latin1") === "%PDF-")
        throw new Error(`${path} isn't Markdown or plain text, which is all Ash can read for now`);
      const text = data.toString("utf8");
      if (!text.trim()) throw new Error(`${path} is empty`);
      return { name: basename(path), text };
    }),
  );
}

/** Gives the agent the documents, and returns where they are. */
export async function giveDocuments(desk: Desk, docs: readonly Doc[]): Promise<string[]> {
  return Promise.all(
    docs.map(async (d, i) => {
      const name = `documents/${String(i + 1)}-${d.name.replace(/[^\w.-]+/g, "-")}`;
      await desk.give(name, d.text);
      return `/ash/in/${name}`;
    }),
  );
}
