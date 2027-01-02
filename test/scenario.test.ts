import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { GitHub } from "../src/github/client.js";
import { resetCode, verifyCode } from "../src/sandbox/reset.js";
import { creationOrder, loadScenario, scenarioTree } from "../src/sandbox/scenario.js";
import { maxParallel } from "../src/tree/graph.js";
import { exec, run } from "../src/util/exec.js";

const pantry = fileURLToPath(new URL("../sandbox/pantry/scenario.yml", import.meta.url));

describe("the pantry scenario", () => {
  it("loads and forms a valid tree", async () => {
    const s = await loadScenario(pantry);
    expect(s.repo).toBe("steview/ash-sandbox");
    expect(s.tickets.length).toBeGreaterThanOrEqual(5);
  });

  it("lets several agents work at once", async () => {
    const s = await loadScenario(pantry);
    expect(maxParallel(scenarioTree(s))).toBe(4);
  });

  it("starts with only unblocked tickets ready", async () => {
    const s = await loadScenario(pantry);
    const ready = scenarioTree(s)
      .tickets.filter((t) => t.status === "ready")
      .map((t) => t.key);
    expect(ready).toEqual(["nutrients-table"]);
  });

  it("creates blockers before the tickets they block", async () => {
    const s = await loadScenario(pantry);
    const seen = new Set<string>();
    for (const t of creationOrder(s)) {
      for (const b of t.blocked_by) expect(seen.has(b)).toBe(true);
      seen.add(t.key);
    }
  });
});

const EPIC = "epic: { title: E, body: B }\ntickets: [{ key: a, title: A, body: B }]\n";

describe("a scenario that brings its own code", () => {
  /** GitHub's side of a reset, which names trees and commits after what is in them. */
  const fake = () => {
    const made: { tree?: unknown; parents?: unknown }[] = [];
    let main = "old";
    let branches = ["main", "left-over"];
    const gh = {
      list: (path: string) =>
        Promise.resolve(
          path.includes("/pulls")
            ? []
            : branches.map((b) => ({ ref: `refs/heads/${b}`, object: { sha: "x" } })),
        ),
      get: () => Promise.resolve({ object: { sha: main, type: "commit" } }),
      request: (method: string, path: string, body?: { sha?: string }) => {
        if (method === "PATCH") main = body?.sha ?? "";
        if (method === "DELETE") branches = branches.filter((b) => !path.endsWith(`/${b}`));
        if (method === "POST") made.push(body as object);
        return Promise.resolve({ sha: JSON.stringify(body) });
      },
    } as unknown as GitHub;
    return { gh, made, moved: () => (main = "moved") };
  };
  const repo = { owner: "o", name: "r" };

  it("makes main one commit of its files, without what git ignores", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ash-scenario-"));
    await mkdir(join(dir, "code", "bin"), { recursive: true });
    await writeFile(join(dir, "code", ".gitignore"), "node_modules\n");
    await writeFile(join(dir, "code", "node_modules"), "");
    await writeFile(join(dir, "code", "bin", "check"), "#!/bin/sh\n", { mode: 0o755 });
    await writeFile(join(dir, "scenario.yml"), `repo: o/r\nfiles: code\n${EPIC}`);
    await run(exec, "git", ["init", "--quiet", dir]);
    const scenario = await loadScenario(join(dir, "scenario.yml"));

    const { gh, made, moved } = fake();
    expect((await resetCode(gh, repo, scenario)).deletedBranches).toEqual(["left-over"]);
    expect(made[0]?.tree).toEqual([
      { path: ".gitignore", mode: "100644", type: "blob", content: "node_modules\n" },
      { path: "bin/check", mode: "100755", type: "blob", content: "#!/bin/sh\n" },
    ]);
    expect(made[1]?.parents).toEqual([]);
    expect(await verifyCode(gh, repo, scenario)).toEqual([]);
    moved();
    expect(await verifyCode(gh, repo, scenario)).toEqual([
      { what: "main is not at the scenario's files" },
    ]);
  });

  it("needs either code or a tag to start from", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ash-scenario-"));
    const file = join(dir, "scenario.yml");
    for (const start of ["", "files: a\nbaseline: b\n"]) {
      await writeFile(file, `repo: o/r\n${start}${EPIC}`);
      await expect(loadScenario(file)).rejects.toThrow("either baseline or files");
    }
  });

  it.each(["tab", "shelf"])("%s has three tickets to start with", async (name) => {
    const s = await loadScenario(
      fileURLToPath(new URL(`../sandbox/${name}/scenario.yml`, import.meta.url)),
    );
    expect(scenarioTree(s).tickets.filter((t) => t.status === "ready")).toHaveLength(3);
  });
});
