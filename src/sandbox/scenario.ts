import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { deriveStatus, validate, type Tree } from "../tree/graph.js";

const TicketSchema = z.object({
  key: z.string().regex(/^[a-z0-9-]+$/, "keys are lower-case words joined by hyphens"),
  title: z.string().min(1),
  body: z.string().min(1),
  blocked_by: z.array(z.string()).default([]),
});

const ScenarioSchema = z
  .object({
    repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "repo is owner/name"),
    /** The tag in the repository that its code starts from. */
    baseline: z.string().min(1).optional(),
    /** The folder with the code to start from, beside the scenario file. */
    files: z.string().min(1).optional(),
    epic: z.object({ title: z.string().min(1), body: z.string().min(1) }),
    tickets: z.array(TicketSchema).min(1),
  })
  .strict()
  .refine((s) => (s.baseline === undefined) !== (s.files === undefined), {
    error: "give either baseline or files",
  });

export type Scenario = z.infer<typeof ScenarioSchema>;
export type ScenarioTicket = z.infer<typeof TicketSchema>;

/** Reads and checks a scenario file, including that its tickets form a valid tree. */
export async function loadScenario(path: string): Promise<Scenario> {
  const scenario = ScenarioSchema.parse(parse(await readFile(path, "utf8")));
  validate(scenarioTree(scenario));
  return scenario.files ? { ...scenario, files: join(dirname(path), scenario.files) } : scenario;
}

/** The scenario's tickets as a dependency tree, before any work has started. */
export function scenarioTree(scenario: Scenario): Tree {
  return {
    epic: { key: "epic", title: scenario.epic.title },
    tickets: scenario.tickets.map((t) => ({
      key: t.key,
      title: t.title,
      blockedBy: t.blocked_by,
      status: deriveStatus({
        closed: false,
        running: false,
        inReview: false,
        openBlockers: t.blocked_by.length,
      }),
    })),
  };
}

/** Orders tickets so each comes after its blockers, keeping file order otherwise. */
export function creationOrder(scenario: Scenario): ScenarioTicket[] {
  const done = new Set<string>();
  const order: ScenarioTicket[] = [];
  while (order.length < scenario.tickets.length) {
    const next = scenario.tickets.find(
      (t) => !done.has(t.key) && t.blocked_by.every((b) => done.has(b)),
    );
    if (!next) throw new Error("scenario tickets have a cycle");
    order.push(next);
    done.add(next.key);
  }
  return order;
}
