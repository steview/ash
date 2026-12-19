import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";

/**
 * A project's `.ash/config.yml`. Every field has a default, so a project
 * that writes nothing still works: the file only holds what it changes.
 */
export const ConfigSchema = z
  .object({
    /** The branch Ash works from and opens pull requests against. */
    base: z.string().min(1).default("main"),
    agent: z
      .object({
        /** Which coding agent runs the ticket. */
        provider: z.enum(["claude-code", "script"]).default("claude-code"),
        /** The model, in the agent's own naming. Unset means the agent's default. */
        model: z.string().min(1).optional(),
        /** Agent version to install in the worker image. */
        version: z.string().min(1).default("2.1.353"),
        /** For the "script" agent: a shell command run in place of a coding agent. */
        script: z.string().min(1).optional(),
      })
      .strict()
      .default({ provider: "claude-code", version: "2.1.353" }),
    /** The command that says whether the project is healthy, run from the repo root. */
    check: z.string().min(1).default(".ash/check"),
    /** The stack image definition, relative to the repo root. */
    image: z.string().min(1).default(".ash/Containerfile"),
    /** Sidecar services, relative to the repo root. Missing file means none. */
    services: z.string().min(1).default(".ash/services.yml"),
    /** Paths inside the worker kept between runs, such as package caches. */
    caches: z.array(z.string().startsWith("/")).default([]),
    /** Extra environment for the worker. Never put secrets here. */
    env: z.record(z.string(), z.string()).default({}),
    timeouts: z
      .object({
        /** Longest the agent may run, in minutes. */
        agent_minutes: z.number().int().positive().default(60),
        /** Longest the check may run, in minutes. */
        check_minutes: z.number().int().positive().default(20),
      })
      .strict()
      .default({ agent_minutes: 60, check_minutes: 20 }),
  })
  .strict();

export type Config = z.infer<typeof ConfigSchema>;

/** Parses config text. Empty text gives the defaults. */
export function parseConfig(text: string): Config {
  const raw: unknown = text.trim() ? parse(text) : {};
  return ConfigSchema.parse(raw ?? {});
}

/** Reads `.ash/config.yml` from a checkout, or returns the defaults if there is none. */
export async function loadConfig(repoDir: string): Promise<Config> {
  return parseConfig(await readOptional(join(repoDir, ".ash", "config.yml")));
}

export async function readOptional(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw err;
  }
}
