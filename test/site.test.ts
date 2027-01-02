import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseProject } from "../src/hosts/resolve.js";

type Chosen = Record<"tickets" | "code" | "agent" | "sandbox", string>;
interface Commands {
  PARTS: Record<keyof Chosen, Record<string, string>>;
  settle: (chosen: Chosen) => Chosen;
  project: (chosen: Chosen) => string;
  commands: (chosen: Chosen) => { init: string; run: string };
}

const root = join(import.meta.dirname, "..");
const site = (await import(join(root, "site", "commands.js"))) as Commands;

describe("the website", () => {
  it("links only to documentation pages that exist", async () => {
    const html = await readFile(join(root, "site", "index.html"), "utf8");
    const pages = [...html.matchAll(/ash\/blob\/main\/([^"#]+)/g)].map((m) => m[1] ?? "");
    expect(pages.length).toBeGreaterThan(5);
    for (const page of pages) expect((await stat(join(root, page))).isFile(), page).toBe(true);
  });

  it("offers a choice for each part the page describes", async () => {
    const html = await readFile(join(root, "site", "index.html"), "utf8");
    const shown = [...html.matchAll(/<input[^>]*name="(\w+)"[^>]*value="([\w-]+)"/g)].map(
      (m) => `${m[1] ?? ""} ${m[2] ?? ""}`,
    );
    const known = Object.entries(site.PARTS).flatMap(([part, options]) =>
      Object.keys(options).map((option) => `${part} ${option}`),
    );
    expect(shown.sort()).toEqual(known.sort());
  });

  it("shows projects and options that Ash understands, for every combination", async () => {
    const { PARTS, settle, project, commands } = site;
    const wizard = await readFile(join(root, "src", "project", "wizard.ts"), "utf8");
    for (const sandbox of Object.keys(PARTS.sandbox)) expect(wizard).toContain(`"${sandbox}"`);
    for (const code of Object.keys(PARTS.code))
      for (const tickets of Object.keys(PARTS.tickets))
        for (const agent of Object.keys(PARTS.agent))
          for (const sandbox of Object.keys(PARTS.sandbox)) {
            const chosen = settle({ tickets, code, agent, sandbox });
            expect(settle(chosen)).toEqual(chosen);
            const spec = parseProject(project(chosen));
            expect(spec.forge).toBe(chosen.code);
            expect(spec.tickets?.kind ?? chosen.code).toBe(chosen.tickets);
            expect(commands(chosen).init).toContain(`--repo ${project(chosen)}`);
          }
  });

  it("loads nothing from other sites", async () => {
    for (const name of await readdir(join(root, "site"))) {
      if (!/\.(html|css|js)$/.test(name)) continue;
      const text = await readFile(join(root, "site", name), "utf8");
      expect(text).not.toMatch(/(src=|<link[^>]*href=|url\(|from )["']?https?:/);
    }
  });
});
