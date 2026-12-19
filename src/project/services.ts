import { join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { readOptional } from "./config.js";

/**
 * Sidecar services from `.ash/services.yml`. Each runs in its own container on
 * the run's private network, reachable from the worker by its name.
 *
 *   postgres:
 *     image: postgres:16
 *     env: { POSTGRES_PASSWORD: pantry }
 *     ready: pg_isready -U pantry
 *     worker_env:
 *       DATABASE_URL: postgres://pantry:pantry@postgres:5432/pantry
 */
const ServiceSchema = z
  .object({
    image: z.string().min(1),
    env: z.record(z.string(), z.string()).default({}),
    /** A command run inside the service until it succeeds, to know it is ready. */
    ready: z.string().min(1).optional(),
    /** Environment the worker needs to reach this service. */
    worker_env: z.record(z.string(), z.string()).default({}),
  })
  .strict();

const ServicesSchema = z.record(z.string().regex(/^[a-z][a-z0-9-]*$/), ServiceSchema);

export type Service = z.infer<typeof ServiceSchema> & { readonly name: string };

export function parseServices(text: string): Service[] {
  if (!text.trim()) return [];
  const parsed = ServicesSchema.parse(parse(text) ?? {});
  return Object.entries(parsed).map(([name, s]) => ({ name, ...s }));
}

export async function loadServices(repoDir: string, path: string): Promise<Service[]> {
  return parseServices(await readOptional(join(repoDir, path)));
}

/** All the environment the worker gets from its services, checking names don't clash. */
export function workerEnvFromServices(services: readonly Service[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const s of services) {
    for (const [k, v] of Object.entries(s.worker_env)) {
      if (k in env) throw new Error(`services set ${k} more than once`);
      env[k] = v;
    }
  }
  return env;
}
