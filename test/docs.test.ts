import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");

/** The anchors GitHub gives a page's headings. */
const anchors = (markdown: string): string[] =>
  [...markdown.replace(/^```[\s\S]*?^```/gm, "").matchAll(/^#+ (.+)$/gm)].map((m) =>
    (m[1] ?? "")
      .toLowerCase()
      .replace(/[^\p{L}\p{N} _-]/gu, "")
      .replaceAll(" ", "-"),
  );

const pages = async (): Promise<string[]> => [
  join(root, "README.md"),
  ...(await readdir(join(root, "docs"))).map((name) => join(root, "docs", name)),
];

describe("the documentation", () => {
  it("has no broken links between its pages", async () => {
    const broken: string[] = [];
    for (const page of await pages()) {
      const text = await readFile(page, "utf8");
      for (const [, target = ""] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
        if (/^[a-z]+:/.test(target)) continue;
        const [path = "", anchor] = target.split("#");
        const file = path ? join(dirname(page), path) : page;
        const found =
          (await stat(file).catch(() => undefined)) !== undefined &&
          (!anchor || anchors(await readFile(file, "utf8")).includes(anchor));
        if (!found) broken.push(`${relative(root, page)}: ${target}`);
      }
    }
    expect(broken).toEqual([]);
  });

  it("lists every page in its index", async () => {
    const index = await readFile(join(root, "docs", "README.md"), "utf8");
    const names = (await readdir(join(root, "docs"))).filter((name) => name !== "README.md");
    expect(names.filter((name) => !index.includes(`](${name})`))).toEqual([]);
  });
});
