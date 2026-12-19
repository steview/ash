import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { creationOrder, loadScenario, scenarioTree } from "../src/sandbox/scenario.js";
import { maxParallel } from "../src/tree/graph.js";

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
