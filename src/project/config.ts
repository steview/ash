import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { BOARD_ADDRESS_RULE, boardAddress } from "../board/address.js";
import { ROUTINE_TOKEN_NAME, ROUTINE_TOKEN_NAME_RULE } from "../cloud/cloud.js";
import type { Severity } from "../security/scan.js";
import {
  bodyProblem,
  branchProblem,
  DEFAULT_BODY,
  DEFAULT_BRANCH,
  DEFAULT_TITLE,
  titleProblem,
} from "./conventions.js";
import { COMMIT_EMAIL, COMMIT_NAME } from "./identity.js";
import {
  allowedFiles,
  ashHomeOf,
  isShared,
  locate,
  notAllowed,
  readShared,
  SharedFileError,
} from "./shared.js";

/** The version of each coding agent Ash installs unless a project names another. */
const AGENT_VERSIONS = { "claude-code": "2.1.353", opencode: "2.6.7", script: "none" } as const;
const PROVIDERS = ["claude-code", "opencode", "script"] as const;

/** An address without a sign-in, query or fragment: keys come from Ash's environment instead. */
function plainHttpUrl(text: string): boolean {
  if (!URL.canParse(text)) return false;
  const u = new URL(text);
  return /^https?:$/.test(u.protocol) && !u.username && !u.password && !u.search && !u.hash;
}

/** A model server that speaks OpenAI's chat API, such as Ollama, LM Studio, llama.cpp or vLLM. */
const EndpointSchema = z
  .object({
    /** The API's address, as this machine reaches it. "localhost" means the machine running Ash. */
    url: z.string().refine(plainHttpUrl, "isn't a plain http:// or https:// address"),
    /** The context window the server gives the model, in tokens. OpenCode condenses its history to fit. */
    context: z.number().int().min(8192).default(32_768),
  })
  .strict();
export type Endpoint = z.infer<typeof EndpointSchema>;

/**
 * A project's `.ash/config.yml`. Every field has a default, so a project
 * that writes nothing still works: the file only holds what it changes.
 */
const AgentSchema = z
  .object({
    /** Which coding agent runs. */
    provider: z.enum(PROVIDERS).default("claude-code"),
    /** The model, in the agent's own naming. Unset means the agent's default; OpenCode needs one. */
    model: z.string().min(1).optional(),
    /** Agent version to install in the worker image. Unset means the one Ash is tested with. */
    version: z.string().min(1).optional(),
    /** For the "script" agent: a shell command run in place of a coding agent. */
    script: z.string().min(1).optional(),
    /** For OpenCode: a model server to use in place of its own gateway. `model` is then the server's name for it. */
    endpoint: EndpointSchema.optional(),
  })
  .strict()
  .transform((a) => ({ ...a, version: a.version ?? AGENT_VERSIONS[a.provider] }));

/**
 * A role's settings: any it leaves out come from `agent`. A role that names a
 * different provider doesn't take `agent`'s model or version, which mean
 * nothing to another agent.
 */
const RoleSchema = z
  .object({
    provider: z.enum(PROVIDERS).optional(),
    model: z.string().min(1).optional(),
    version: z.string().min(1).optional(),
    script: z.string().min(1).optional(),
    endpoint: EndpointSchema.optional(),
  })
  .strict();

/** A template that `problem` finds nothing wrong with. */
const template = (problem: (text: string) => string | undefined) =>
  z.string().superRefine((text, ctx) => {
    const message = problem(text);
    if (message) ctx.addIssue({ code: "custom", message });
  });

/** How branches and pull requests are named and described. See docs/pull-requests.md. */
const PullsSchema = z
  .object({
    /** A branch's name, from {key}, {ticket}, {slug} and {type}. */
    branch: template(branchProblem).default(DEFAULT_BRANCH),
    /** A pull request's title, from {ticket}, {key}, {title} and {type}. */
    title: template(titleProblem).default(DEFAULT_TITLE),
    /** Its description, from {closes}, {ticket}, {url}, {summary}, {screenshots} and {report}. */
    body: template(bodyProblem).default(DEFAULT_BODY),
    /**
     * The project's own pull request template, for the builder to fill in as its
     * summary. Unset means the file GitHub or GitLab would use; false means none.
     */
    template: z.union([z.literal(false), z.string().min(1)]).optional(),
    /** What {type} says for a ticket with a label. `default` is for tickets with none of them. */
    types: z
      .record(z.string(), z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, "isn't one plain word"))
      .default({}),
  })
  .strict();

/** A board column's name, or several: the first is where Ash puts tickets. */
const ColumnSchema = z
  .union([z.string().min(1), z.array(z.string().min(1)).min(1)])
  .transform((c) => (typeof c === "string" ? [c] : c))
  .optional();

/** A project board that `ash serve` keeps up to date. See docs/project-boards.md. */
const BoardSchema = z
  .object({
    /** The board's address, such as https://github.com/users/you/projects/3. */
    url: z.string().refine((u) => boardAddress(u) !== undefined, BOARD_ADDRESS_RULE),
    /** Tickets with any of these labels are left off. */
    exclude: z.array(z.string().min(1)).default([]),
    /**
     * Which column shows each state. Unset states use the board's usual names;
     * planning, building, waiting and review otherwise go with in_progress.
     */
    columns: z
      .object({
        not_started: ColumnSchema,
        in_progress: ColumnSchema,
        planning: ColumnSchema,
        building: ColumnSchema,
        waiting: ColumnSchema,
        review: ColumnSchema,
        done: ColumnSchema,
      })
      .strict()
      .default({}),
  })
  .strict();
export type BoardSettings = z.infer<typeof BoardSchema>;

export const ROLES = ["plan", "build", "code_review", "correctness_review", "learn"] as const;
export type Role = (typeof ROLES)[number];

export const ConfigSchema = z
  .object({
    /**
     * A config outside the project to start from, so that several projects can
     * share one: an absolute path, or one from the home folder. What the
     * project sets itself wins.
     */
    extends: z
      .string()
      .refine(isShared, "must be a path outside the project, starting with / or ~/")
      .optional(),
    /** The branch Ash works from and opens pull requests against. */
    base: z.string().min(1).default("main"),
    /**
     * The name and email on Ash's commits. ASH_COMMIT_NAME and ASH_COMMIT_EMAIL
     * win over these. Unset means the machine's global git identity.
     */
    commits: z
      .object({
        name: z.string().regex(COMMIT_NAME, "isn't a name git can use").optional(),
        email: z.string().regex(COMMIT_EMAIL, "isn't an email address").optional(),
        /**
         * Keep the lines agents add to commit messages to credit themselves, such as
         * a co-author line. ASH_COMMIT_CREDIT_AGENT wins over this.
         */
        credit_agent: z.boolean().default(true),
      })
      .strict()
      .default({ credit_agent: true }),
    pulls: PullsSchema.default({
      branch: DEFAULT_BRANCH,
      title: DEFAULT_TITLE,
      body: DEFAULT_BODY,
      types: {},
    }),
    /** The coding agent for every role, unless a role says otherwise. */
    agent: AgentSchema.default({ provider: "claude-code", version: AGENT_VERSIONS["claude-code"] }),
    /** Per-role agent and model: plan, build, code_review, correctness_review, learn. */
    roles: z
      .object({
        plan: RoleSchema.optional(),
        build: RoleSchema.optional(),
        code_review: RoleSchema.optional(),
        correctness_review: RoleSchema.optional(),
        learn: RoleSchema.optional(),
      })
      .strict()
      .default({}),
    /** Post a plan and wait for a person before building. A ticket labelled ash:no-plan skips it. */
    plan_review: z.boolean().default(true),
    review: z
      .object({
        /** Rounds of fixing reviewer findings before Ash asks a person. */
        max_fix_rounds: z.number().int().min(0).max(5).default(2),
      })
      .strict()
      .default({ max_fix_rounds: 2 }),
    /**
     * When the project's own CI fails on one of Ash's pull requests, `ash serve` has the
     * builder fix it. `false` means Ash never reads CI.
     */
    ci: z
      .union([
        z.literal(false),
        z
          .object({
            /** Tries on each pull request before Ash asks a person. */
            max_attempts: z.number().int().min(1).max(10).default(3),
          })
          .strict(),
      ])
      .default({ max_attempts: 3 }),
    /**
     * When people finish with one of Ash's pull requests, propose rules from what
     * they changed or turned down, as a pull request that edits `.ash/rules.md`.
     */
    learn: z.boolean().default(true),
    /**
     * Mutation testing on the changed lines: a command run from the repo root
     * with ASH_BASE set to the base commit. Runs only if the file exists.
     */
    mutation: z.string().min(1).default(".ash/mutate"),
    /**
     * Takes pictures of the user interface, for the pull request: a command run
     * from the repo root that writes images to the folder in ASH_SCREENSHOTS.
     * Runs only if the file exists.
     */
    screenshots: z.string().min(1).default(".ash/screenshots"),
    /**
     * What Ash scans a finished branch for before it leaves this machine.
     * Settle false alarms in the scanners' own files on the base branch:
     * `.betterleaksignore`, `.betterleaks.toml` and `osv-scanner.toml`.
     */
    security: z
      .object({
        /** Look for secrets in every commit, and never push a branch that holds one. */
        secrets: z.boolean().default(true),
        /** Look for known vulnerabilities in the dependencies the branch adds. */
        dependencies: z.boolean().default(true),
        /** The least serious added vulnerability that must be fixed. The rest are only listed. */
        severity: z.enum(["low", "medium", "high", "critical"]).default("high"),
      })
      .strict()
      .default({ secrets: true, dependencies: true, severity: "high" satisfies Severity }),
    /** Keep a project board up to date with the project's tickets. Unset means none. */
    board: BoardSchema.optional(),
    /**
     * The tracker's own statuses that Ash moves a ticket to while it works on it, when the
     * usual names don't fit. `false` leaves statuses alone.
     */
    statuses: z
      .union([
        z.literal(false),
        z
          .object({
            in_progress: z.string().min(1).optional(),
            /** Once the pull request is ready for review. */
            review: z.string().min(1).optional(),
          })
          .strict(),
      ])
      .optional(),
    /**
     * Who to assign a ticket to when Ash starts it, if it is nobody's yet: "me"
     * for whoever Ash signs in as, or a person's name in the tracker.
     */
    assign: z.string().min(1).optional(),
    /**
     * Where to tell people when a run ends, besides GitHub. Each target names
     * the environment variable that holds its URL, because webhook URLs are secrets.
     */
    notify: z
      .array(
        z
          .object({
            type: z.enum(["slack", "webhook"]),
            url_env: z.string().regex(/^[A-Z_][A-Z0-9_]*$/),
            /** Which outcomes to send. Empty means all of them. */
            on: z.array(z.string()).default([]),
          })
          .strict(),
      )
      .default([]),
    /**
     * Where agents run: containers on this machine through Docker (also
     * OrbStack, Docker Desktop, Colima) or Podman, the same containers on a
     * machine in Daytona that lasts as long as the run (`daytona`), or Claude Code
     * cloud sessions fired through a routine (`claude-cloud`, with `cloud.routine`).
     */
    sandbox: z.enum(["docker", "podman", "daytona", "claude-cloud"]).default("docker"),
    /**
     * For `sandbox: daytona`: the most processor cores and memory a run's machine may use.
     * Daytona charges for what it uses. One of its cores is two virtual processors.
     */
    daytona: z
      .object({
        cores: z.number().multipleOf(0.5).min(0.5).max(64).default(2),
        memory_gb: z.number().int().min(2).max(256).default(8),
      })
      .strict()
      .prefault({}),
    /**
     * For `sandbox: claude-cloud`: the routine's API trigger id, and the environment variable that
     * holds its token, if not ASH_ROUTINE_TOKEN. A token works only for its own routine.
     * `container: true` builds `image` in each session and runs the project's commands in it,
     * with `services` beside it, instead of using what the cloud environment has installed.
     */
    cloud: z
      .object({
        routine: z
          .string()
          .regex(/^trig_[A-Za-z0-9]+$/)
          .optional(),
        token_env: z.string().regex(ROUTINE_TOKEN_NAME, ROUTINE_TOKEN_NAME_RULE).optional(),
        container: z.boolean().default(false),
      })
      .strict()
      .default({ container: false }),
    /** The command that says whether the project is healthy, run from the repo root. */
    check: z.string().min(1).default(".ash/check"),
    /**
     * The stack image definition (a Dockerfile), relative to the repo root. An absolute
     * path, or one starting with ~/, is a file that several projects can share.
     */
    image: z.string().min(1).default(".ash/Containerfile"),
    /** Sidecar services, relative to the repo root. Missing file means none. */
    services: z.string().min(1).default(".ash/services.yml"),
    /** Paths inside the worker kept between runs, such as package caches. */
    caches: z.array(z.string().startsWith("/")).default([]),
    /** Extra environment for the worker. Never put secrets here. */
    env: z.record(z.string(), z.string()).default({}),
    /**
     * Which hosts workers can reach. Workers sit on a private network whose
     * only way out is Ash's egress proxy. "enforce" blocks hosts that aren't
     * allowed, "log" lets them through but lists them, and "off" gives workers
     * the open network. `allow` adds to Ash's defaults: the agent's own hosts
     * and the common package registries. "*.example.com" matches subdomains, and
     * "example.com:8443" allows only that port.
     */
    egress: z
      .object({
        mode: z.enum(["enforce", "log", "off"]).default("enforce"),
        allow: z.array(z.string().regex(/^(\*\.)?[a-z0-9.-]+(:\d+)?$/i)).default([]),
      })
      .strict()
      .default({ mode: "enforce", allow: [] }),
    timeouts: z
      .object({
        /** Longest the agent may run, in minutes. */
        agent_minutes: z.number().int().positive().default(60),
        /** Longest the check may run, in minutes. */
        check_minutes: z.number().int().positive().default(20),
        /** Longest mutation testing may run, in minutes. It is stopped, not failed, after that. */
        mutation_minutes: z.number().int().positive().default(10),
        /** Longest one run of the screenshots script may take, in minutes. */
        screenshot_minutes: z.number().int().positive().default(10),
      })
      .strict()
      .default({
        agent_minutes: 60,
        check_minutes: 20,
        mutation_minutes: 10,
        screenshot_minutes: 10,
      }),
  })
  .strict();

export type Config = z.infer<typeof ConfigSchema>;
export type AgentSettings = z.infer<typeof AgentSchema>;

/** The model reviewers use with Claude Code unless their role names one. */
export const REVIEWER_MODEL = "opus";

/**
 * The agent settings for one role: the role's own, falling back to `agent`.
 * Reviewers on Claude Code use the strongest model unless their role names
 * another, because a lenient review costs more than a slower one.
 */
export function agentSettings(config: Config, role: Role): AgentSettings {
  const r = config.roles[role] ?? {};
  const settings: AgentSettings = {
    ...(r.provider && r.provider !== config.agent.provider
      ? {
          provider: r.provider,
          version: AGENT_VERSIONS[r.provider],
          ...(config.agent.script ? { script: config.agent.script } : {}),
        }
      : config.agent),
    ...(r.version ? { version: r.version } : {}),
    ...(r.model ? { model: r.model } : {}),
    ...(r.script ? { script: r.script } : {}),
    ...(r.endpoint ? { endpoint: r.endpoint } : {}),
  };
  const reviewer = role === "code_review" || role === "correctness_review";
  if (reviewer && !r.model && settings.provider === "claude-code") {
    settings.model = REVIEWER_MODEL;
  }
  return settings;
}

const parseRaw = (text: string): unknown => (text.trim() ? parse(text) : undefined) ?? {};

/** Parses config text as it stands, without what it extends. Empty text gives the defaults. */
export function parseConfig(text: string): Config {
  return ConfigSchema.parse(parseRaw(text));
}

type Raw = Record<string, unknown>;
const isMap = (v: unknown): v is Raw => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * A project's settings on top of shared ones. Groups combine, setting by
 * setting; lists and single values replace. A project that names a different
 * agent takes none of the shared agent's settings, which mean nothing to it.
 */
function layer(shared: Raw, own: Raw): Raw {
  const out: Raw = { ...shared };
  for (const [key, value] of Object.entries(own)) {
    const under = out[key];
    const combine =
      isMap(under) &&
      isMap(value) &&
      !("provider" in value && value.provider !== (under.provider ?? "claude-code"));
    out[key] = combine ? layer(under, value) : value;
  }
  return out;
}

export interface ConfigPlace {
  env?: NodeJS.ProcessEnv;
  /** Ash's folder on this machine, if not the one `env` names. */
  ashHome?: string;
  /** Shared files to allow for now, as well as those allowed on this machine. */
  allow?: readonly string[];
}

/**
 * The settings a project's config text gives on this machine, with the shared
 * config it extends. Refuses a shared file nobody has allowed here. A
 * Containerfile the shared config names needs no permission of its own.
 */
export async function resolveConfig(
  text: string,
  { env = process.env, ashHome = ashHomeOf(env), allow = [] }: ConfigPlace = {},
): Promise<{ config: Config; settings: Raw }> {
  const own = parseRaw(text);
  const config = ConfigSchema.parse(own);
  if (!isMap(own)) return { config, settings: {} };
  const allowed = await allowedFiles(ashHome);
  for (const p of allow) allowed.add(locate(p, env));
  if (own.image !== undefined && isShared(config.image) && !allowed.has(locate(config.image, env)))
    throw notAllowed(config.image, "--containerfile");
  const from = config.extends;
  if (!from) return { config, settings: own };
  if (!allowed.has(locate(from, env))) throw notAllowed(from, "--config");

  const sharedText = await readShared(from, env);
  let shared: unknown;
  try {
    shared = parseRaw(sharedText);
    if (ConfigSchema.parse(shared).extends) throw new Error("it can't extend another config");
  } catch (err) {
    throw new SharedFileError(
      `The shared config ${from} is invalid: ${err instanceof Error ? err.message : String(err)}`,
      "correct that file",
    );
  }
  const settings = layer(shared as Raw, own);
  return { config: ConfigSchema.parse(settings), settings };
}

/** Reads `.ash/config.yml` from a checkout, or returns the defaults if there is none. */
export async function loadConfig(repoDir: string, place?: ConfigPlace): Promise<Config> {
  const text = await readOptional(join(repoDir, ".ash", "config.yml"));
  return (await resolveConfig(text, place)).config;
}

export async function readOptional(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw err;
  }
}
