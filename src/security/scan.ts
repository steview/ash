/**
 * The security gate: before a branch leaves this machine, Ash looks for
 * secrets in its commits and for known vulnerabilities in the dependencies it
 * adds. Both scanners run in containers of their own, on a copy of the
 * commits, so neither the agent nor the change itself can alter what is
 * scanned or how: any settings for them come from the base branch.
 */

import { mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ContainerSpec, Docker } from "../docker/docker.js";
import { run, type Exec, type ExecResult } from "../util/exec.js";

/** Betterleaks 2.0.3, by digest, so a moved tag can't change what runs. */
export const SECRETS_IMAGE =
  "ghcr.io/betterleaks/betterleaks@sha256:71cbc4c4a4e5778ee99f178c0ddd1cfd5c7df2619c95b159fe3514e0dab27cf3";
/** OSV-Scanner 2.8.1. It reads the lockfiles of every common stack. */
export const DEPENDENCIES_IMAGE =
  "ghcr.io/google/osv-scanner@sha256:d643fe87a1690564aad3675d994a2b602b03ac8284f54ee832b2222d0c0c2612";
/** Where OSV-Scanner looks vulnerabilities up. It is sent package names and versions, not code. */
export const DEPENDENCIES_HOST = "api.osv.dev";

/** Files on the base branch that people can use to settle false alarms, in the scanners' own formats. */
export const SECRETS_CONFIG = ".betterleaks.toml";
export const SECRETS_IGNORE = ".betterleaksignore";
export const DEPENDENCIES_CONFIG = "osv-scanner.toml";

export const SEVERITIES = { low: 0.1, medium: 4, high: 7, critical: 9 } as const;
export type Severity = keyof typeof SEVERITIES;

export interface SecretFinding {
  rule: string;
  /** What kind of secret it looks like. Never the secret itself. */
  what: string;
  /** `path:line`, or "a commit message". */
  where: string;
  /** A credential in a known provider's format, or a private key: not a guess. */
  certain: boolean;
  /** Hash of the value, as `.betterleaksignore` wants it. Kept out of anything Ash posts. */
  fingerprint: string;
}

export interface Vulnerability {
  ecosystem: string;
  name: string;
  version: string;
  /** Its id and aliases, the id first. */
  ids: string[];
  /** CVSS score, or null if nobody has given it one. */
  score: number | null;
  /** Why it is listed without being a vulnerability as such, for example "unmaintained". */
  notice?: string;
  fixed: string[];
  summary: string;
  lockfile: string;
}

export interface SecretsResult {
  status: "off" | "failed" | "done";
  /** Why it didn't run. */
  reason?: string;
  /** In the files as the branch leaves them. */
  now: SecretFinding[];
  /** Only in commits, or messages, that haven't left this machine. */
  past: SecretFinding[];
  /** In commits that were already on the forge. */
  published: SecretFinding[];
}

export interface DependenciesResult {
  /** `nothing` means there is no lockfile Ash can read. */
  status: "off" | "failed" | "nothing" | "done";
  reason?: string;
  /** What the branch adds that is serious enough to fix first. */
  added: Vulnerability[];
  /** What it adds that is below the project's threshold. */
  minor: Vulnerability[];
  /** How many the base already had. */
  existing: number;
}

export interface SecurityResult {
  secrets: SecretsResult;
  dependencies: DependenciesResult;
  /** Failing to scan doesn't fail the gate: this machine has no container runtime to scan with. */
  optional?: true;
  /** How many commits Ash combined, to drop a secret from the ones in between. */
  combined?: number;
}

export interface ScanRange {
  /** The repository whose commits to scan: Ash's own, not the one workers write to. */
  repo: string;
  base: string;
  head: string;
  /** The branch's head on the forge, if it is there already. */
  published?: string;
}

export interface ScannerOptions {
  /** A folder of the scanner's own, in the run folder. */
  dir: string;
  logs: string;
  secrets: boolean;
  dependencies: boolean;
  severity: Severity;
  /** For container names. */
  name: string;
  /** The network and environment that reach DEPENDENCIES_HOST. */
  network?: string;
  env?: Readonly<Record<string, string>>;
  extraCa?: string;
}

const TIMEOUT_MS = 5 * 60_000;
const NO_SECRETS = { now: [], past: [], published: [] };
const NO_VULNERABILITIES = { added: [], minor: [], existing: 0 };

export class SecurityScanner {
  private readonly repo: string;
  private readonly settings: string;
  /** The settings files the base branch has. */
  private readonly fromBase = new Set<string>();

  constructor(
    private readonly execFn: Exec,
    private readonly docker: Docker,
    private readonly opts: ScannerOptions,
  ) {
    this.repo = join(opts.dir, "repo.git");
    this.settings = join(opts.dir, "settings");
  }

  /** Fetches the scanners, so a run that can't scan fails before any agent starts. */
  async prepare(): Promise<void> {
    if (this.opts.secrets) await this.docker.pull(SECRETS_IMAGE);
    if (this.opts.dependencies) await this.docker.pull(DEPENDENCIES_IMAGE);
  }

  async scan(range: ScanRange): Promise<SecurityResult> {
    let copied: string | undefined;
    if (this.opts.secrets || this.opts.dependencies) {
      copied = await this.copy(range).then(() => undefined, reasonOf);
    }
    const secrets = async (): Promise<SecretsResult> => {
      if (!this.opts.secrets) return { status: "off", ...NO_SECRETS };
      if (copied) return { status: "failed", reason: copied, ...NO_SECRETS };
      return this.secrets(range).catch((err: unknown) => ({
        status: "failed" as const,
        reason: reasonOf(err),
        ...NO_SECRETS,
      }));
    };
    const dependencies = async (): Promise<DependenciesResult> => {
      if (!this.opts.dependencies) return { status: "off", ...NO_VULNERABILITIES };
      if (copied) return { status: "failed", reason: copied, ...NO_VULNERABILITIES };
      return this.dependencies(range).catch((err: unknown) => ({
        status: "failed" as const,
        reason: reasonOf(err),
        ...NO_VULNERABILITIES,
      }));
    };
    const first = secrets();
    // Each adds to the folder they share, which mustn't change while it is copied elsewhere.
    if (this.docker.remote) await first;
    const [s, d] = await Promise.all([first, dependencies()]);
    return { secrets: s, dependencies: d };
  }

  private git(...args: string[]): Promise<string> {
    return run(this.execFn, "git", ["-C", this.repo, "-c", "core.hooksPath=/dev/null", ...args]);
  }

  /** Copies the commits to a repository of Ash's own, and the base's scanner settings beside it. */
  private async copy(range: ScanRange): Promise<void> {
    await rm(this.opts.dir, { recursive: true, force: true });
    await mkdir(this.settings, { recursive: true });
    this.fromBase.clear();
    await run(this.execFn, "git", ["init", "--quiet", "--bare", this.repo]);
    const commits = [range.base, range.head, ...(range.published ? [range.published] : [])];
    await this.git("fetch", "--quiet", "--no-tags", range.repo, ...new Set(commits));
    for (const path of [SECRETS_CONFIG, SECRETS_IGNORE, DEPENDENCIES_CONFIG]) {
      const r = await this.execFn("git", ["-C", this.repo, "show", `${range.base}:${path}`]);
      if (r.code === 0) this.fromBase.add(path);
      // OSV-Scanner always gets a file, even an empty one, so that it ignores those in the change.
      if (r.code === 0 || path === DEPENDENCIES_CONFIG) {
        await writeFile(join(this.settings, path), r.code === 0 ? r.stdout : "");
      }
    }
    if (this.opts.extraCa) {
      await mkdir(join(this.settings, "ca"));
      await writeFile(join(this.settings, "ca", "extra.crt"), this.opts.extraCa);
    }
  }

  private async secrets(range: ScanRange): Promise<SecretsResult> {
    const { base, head, published } = range;
    const list = async (...args: string[]): Promise<string[]> =>
      (await this.git("rev-list", ...args)).split("\n").filter(Boolean);
    // The whole change as one commit: what the branch leaves in the files, merges included.
    const whole = await this.git(
      "-c",
      "user.name=Ash",
      "-c",
      "user.email=ash@localhost",
      "commit-tree",
      `${head}^{tree}`,
      "-p",
      base,
      "-m",
      "The change",
    );
    const now = await this.secretsIn("now", [whole]);
    const past = await this.secretsIn(
      "past",
      await list(head, `^${base}`, ...(published ? [`^${published}`] : [])),
    );
    const already = published
      ? await this.secretsIn("published", await list(published, `^${base}`))
      : [];
    const left = new Set(now.map((f) => f.fingerprint));
    return {
      status: "done",
      now,
      past: past.filter((f) => !left.has(f.fingerprint)),
      published: already,
    };
  }

  private async secretsIn(label: string, commits: readonly string[]): Promise<SecretFinding[]> {
    if (!commits.length) return [];
    await writeFile(join(this.settings, `commits-${label}`), `${commits.join("\n")}\n`);
    const flag = (name: string, file: string): string[] =>
      this.fromBase.has(file) ? [name, `/scan/settings/${file}`] : [];
    const r = await this.runScanner(`secrets-${label}`, {
      image: SECRETS_IMAGE,
      network: "none",
      command: [
        "git",
        "/scan/repo.git",
        "--commit-list-file",
        `/scan/settings/commits-${label}`,
        "--include",
        "commit-messages",
        // A comment in the change mustn't be able to excuse it.
        "--no-allow-signatures",
        "--redact",
        "--silent",
        "--no-banner",
        "--exit-code",
        "0",
        ...flag("--config", SECRETS_CONFIG),
        ...flag("--ignore-file", SECRETS_IGNORE),
        "--output",
        "-",
      ],
    });
    if (r.code !== 0) throw new Error(failureOf("Betterleaks", r));
    return parseSecrets(r.stdout);
  }

  private async dependencies(range: ScanRange): Promise<DependenciesResult> {
    const after = await this.vulnerabilities("head", range.head);
    if (!after) return { status: "nothing", ...NO_VULNERABILITIES };
    if (!after.length) return { status: "done", ...NO_VULNERABILITIES };
    const before = (await this.vulnerabilities("base", range.base)) ?? [];
    return { status: "done", ...compare(before, after, this.opts.severity) };
  }

  /** The known vulnerabilities at a commit, or undefined if it has no lockfile. */
  private async vulnerabilities(label: string, sha: string): Promise<Vulnerability[] | undefined> {
    // Without LFS or other filters: lockfiles are plain text.
    await this.git(
      "-c",
      "filter.lfs.smudge=",
      "-c",
      "filter.lfs.process=",
      "-c",
      "filter.lfs.required=false",
      "worktree",
      "add",
      "--quiet",
      "--detach",
      join(this.opts.dir, label),
      sha,
    );
    const r = await this.runScanner(`dependencies-${label}`, {
      image: DEPENDENCIES_IMAGE,
      ...(this.opts.network ? { network: this.opts.network } : {}),
      env: {
        ...this.opts.env,
        ...(this.opts.extraCa ? { SSL_CERT_DIR: "/scan/settings/ca:/etc/ssl/certs" } : {}),
      },
      command: [
        "scan",
        "source",
        "--recursive",
        "--include-git-root",
        "--no-ignore",
        "--all-vulns",
        // Only reads lockfiles: resolving or analysing calls can run the project's code.
        "--no-resolve",
        "--no-call-analysis=all",
        `--config=/scan/settings/${DEPENDENCIES_CONFIG}`,
        "--format=json",
        `/scan/${label}`,
      ],
    });
    if (r.code === 128 && !r.timedOut) return undefined;
    if (r.code !== 0 && r.code !== 1) throw new Error(failureOf("OSV-Scanner", r));
    return parseVulnerabilities(r.stdout, `/scan/${label}/`);
  }

  private async runScanner(
    label: string,
    spec: Omit<ContainerSpec, "name" | "mounts">,
  ): Promise<ExecResult> {
    const name = `${this.opts.name}-${label}`;
    await this.docker.remove(name);
    const r = await this.docker.run(
      { ...spec, name, mounts: [{ source: this.opts.dir, target: "/scan", readOnly: true }] },
      { logFile: join(this.opts.logs, `${label}.log`), timeoutMs: TIMEOUT_MS },
    );
    if (r.timedOut) throw new Error(`${label} timed out`);
    return r;
  }
}

/** Why something failed, short and without this machine's home folder: it can end up in public. */
function reasonOf(err: unknown): string {
  const text = (err instanceof Error ? err.message : String(err)).replaceAll(homedir(), "~").trim();
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

function failureOf(tool: string, r: ExecResult): string {
  const said = r.stderr.trim().split("\n").slice(-3).join(" ");
  return `${tool} failed (exit ${String(r.code)})${said ? `: ${said}` : ""}`;
}

function readReport(tool: string, json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    throw new Error(`${tool} gave no report Ash can read`);
  }
}

interface BetterleaksReport {
  findings: {
    rule_id: string;
    description?: string;
    confidence?: string;
    match?: { fingerprint?: string };
    attributes?: Record<string, string>;
    location?: { path?: string; start_line?: number };
  }[];
  scan: { state: string };
}

/** Reads Betterleaks' report. Repeats of one secret in one place count once. */
export function parseSecrets(json: string): SecretFinding[] {
  const report = readReport("Betterleaks", json) as BetterleaksReport;
  if (report.scan.state !== "complete") {
    throw new Error(`Betterleaks didn't finish: ${report.scan.state}`);
  }
  const found = new Map<string, SecretFinding>();
  for (const f of report.findings) {
    const { path, start_line } = f.location ?? {};
    const where = path
      ? `${path}:${String(start_line ?? 1)}`
      : f.attributes?.resource === "git.commit_message"
        ? "a commit message"
        : "a commit";
    const fingerprint = f.match?.fingerprint ?? "";
    found.set(`${f.rule_id} ${where} ${fingerprint}`, {
      rule: f.rule_id,
      what: f.description ?? f.rule_id,
      where,
      certain: f.confidence === "high",
      fingerprint,
    });
  }
  return [...found.values()].sort((a, b) => a.where.localeCompare(b.where));
}

interface OsvReport {
  results?: {
    source: { path: string };
    packages: {
      package: { name: string; version: string; ecosystem: string };
      groups?: { ids: string[]; aliases?: string[]; max_severity?: string }[];
      vulnerabilities?: {
        id: string;
        summary?: string;
        affected?: {
          package?: { name?: string };
          database_specific?: { informational?: string | null };
          ranges?: { events?: { fixed?: string }[] }[];
        }[];
      }[];
    }[];
  }[];
}

export function parseVulnerabilities(json: string, root: string): Vulnerability[] {
  const report = readReport("OSV-Scanner", json) as OsvReport;
  const found = new Map<string, Vulnerability>();
  for (const { source, packages } of report.results ?? []) {
    const lockfile = source.path.startsWith(root) ? source.path.slice(root.length) : source.path;
    for (const p of packages) {
      for (const g of p.groups ?? []) {
        const details = (p.vulnerabilities ?? []).filter((v) => g.ids.includes(v.id));
        const affected = details
          .flatMap((v) => v.affected ?? [])
          .filter((a) => a.package?.name === p.package.name);
        const notice = affected
          .map((a) => a.database_specific?.informational)
          .find((n) => typeof n === "string");
        const score = Number(g.max_severity);
        const fixed = affected
          .flatMap((a) => a.ranges ?? [])
          .flatMap((r) => r.events ?? [])
          .flatMap((e) => (e.fixed && /\d/.test(e.fixed) ? [e.fixed] : []));
        const v: Vulnerability = {
          ecosystem: p.package.ecosystem,
          name: p.package.name,
          version: p.package.version,
          ids: [...new Set([...g.ids, ...(g.aliases ?? [])])],
          score: g.max_severity && !Number.isNaN(score) ? score : null,
          ...(notice ? { notice } : {}),
          fixed: [...new Set(fixed)],
          summary: details.find((d) => d.summary)?.summary ?? "",
          lockfile,
        };
        found.set([v.ecosystem, v.name, v.version, v.ids[0], lockfile].join(" "), v);
      }
    }
  }
  return [...found.values()];
}

/**
 * What a change adds. A vulnerability the base already has in the same
 * package isn't the change's doing, even if it moved the version.
 */
export function compare(
  before: readonly Vulnerability[],
  after: readonly Vulnerability[],
  threshold: Severity,
): Pick<DependenciesResult, "added" | "minor" | "existing"> {
  const keys = (v: Vulnerability): string[] => v.ids.map((id) => `${v.ecosystem} ${v.name} ${id}`);
  const known = new Set(before.flatMap(keys));
  const fresh = after.filter((v) => !keys(v).some((k) => known.has(k)));
  const serious = (v: Vulnerability): boolean => {
    if (v.ids.some((id) => id.startsWith("MAL-"))) return true;
    if (v.score !== null) return v.score >= SEVERITIES[threshold];
    // Unscored: serious until someone says otherwise, unless it is only a notice.
    return v.notice === undefined;
  };
  return {
    added: fresh.filter(serious),
    minor: fresh.filter((v) => !serious(v)),
    existing: after.length - fresh.length,
  };
}
