/** What Ash says and does about what the security scans found. */

import {
  DEPENDENCIES_CONFIG,
  SECRETS_IGNORE,
  type SecretFinding,
  type SecurityResult,
  type Vulnerability,
} from "./scan.js";

const certain = (found: readonly SecretFinding[]): SecretFinding[] =>
  found.filter((f) => f.certain);
const possible = (found: readonly SecretFinding[]): SecretFinding[] =>
  found.filter((f) => !f.certain);

/** Text from a scanned file or an advisory, made safe for a table or list in a comment. */
const plain = (text: string): string => text.replace(/[`|<>\r\n]+/g, " ").trim();

/** Whether the builder can do something about what was found. */
export function needsFix(r: SecurityResult): boolean {
  return certain(r.secrets.now).length > 0 || r.dependencies.added.length > 0;
}

export function securityMet(r: SecurityResult | undefined): boolean {
  if (!r) return true;
  const failed = r.secrets.status === "failed" || r.dependencies.status === "failed";
  return (
    !needsFix(r) &&
    !certain(r.secrets.past).length &&
    !certain(r.secrets.published).length &&
    (!failed || r.optional === true)
  );
}

/** Commits hold something the files no longer do, so combining them would drop it. */
export function worthCombining(r: SecurityResult): boolean {
  return r.secrets.past.length > 0 && !certain(r.secrets.now).length;
}

/**
 * Why the branch mustn't be pushed, or undefined. A push can't be taken back:
 * on a public repository, a secret in it is out for good.
 */
export function whyHeld(r: SecurityResult | undefined): string | undefined {
  if (!r) return undefined;
  if (r.secrets.status === "failed" && !r.optional) {
    return `Ash couldn't scan the branch for secrets, so it didn't push it: ${plain(r.secrets.reason ?? "")}`;
  }
  const out = new Set(r.secrets.published.map((f) => f.fingerprint));
  const held = certain([...r.secrets.now, ...r.secrets.past]).filter(
    (f) => !out.has(f.fingerprint),
  );
  if (!held.length) return undefined;
  return [
    "Ash didn't push the branch, because it holds what looks like a secret:",
    "",
    ...held.map(secretLine),
    "",
    `The commits are in the run folder on the machine that ran this. If the secret is real and in use, replace it. If it's a false alarm, add its fingerprint to \`${SECRETS_IGNORE}\` on the base branch: the fingerprint is in \`run.json\` in the run folder.`,
  ].join("\n");
}

const secretLine = (f: SecretFinding): string => `- \`${plain(f.where)}\`: ${plain(f.what)}`;

function vulnerabilityLine(v: Vulnerability): string {
  const how = v.notice ?? (v.score === null ? "no score" : `CVSS ${v.score.toFixed(1)}`);
  const fix = v.fixed.length ? `fixed in ${v.fixed.map(plain).join(", ")}` : "no fixed version";
  const id = v.ids[0] ?? "";
  return `- \`${plain(v.name)}\` ${plain(v.version)} in \`${plain(v.lockfile)}\`: [${id}](https://osv.dev/vulnerability/${encodeURIComponent(id)}) (${plain(how)}; ${fix}) ${plain(v.summary)}`.trimEnd();
}

/** What the builder must fix, or "". */
export function securityFindings(r: SecurityResult): string {
  const parts: string[] = [];
  const secrets = certain(r.secrets.now);
  if (secrets.length) {
    parts.push(
      `# The change holds secrets\n\nAsh won't push these. Take each one out: read it from the environment instead, and in tests use a value that is plainly made up, or generate one when the test runs. Never copy the value anywhere else, including your summary. Ash clears it from the earlier commits.\n\n${secrets.map(secretLine).join("\n")}\n`,
    );
  }
  if (r.dependencies.added.length) {
    parts.push(
      `# The change adds dependencies with known vulnerabilities\n\nMove each one to a fixed version, or use something else, and commit the updated lockfile. If neither is possible, say why in your summary.\n\n${r.dependencies.added.map(vulnerabilityLine).join("\n")}\n`,
    );
  }
  return parts.join("\n");
}

/** What the reviewers should judge for themselves, or "". */
export function possibleSecrets(r: SecurityResult): string {
  const found = possible(r.secrets.now);
  return found.length ? `${found.map(secretLine).join("\n")}\n` : "";
}

const count = (n: number, one: string, many = `${one}s`): string =>
  `${String(n)} ${n === 1 ? one : many}`;

function secretsCell(r: SecurityResult): string {
  const s = r.secrets;
  if (s.status === "off") return "turned off for this project";
  if (s.status === "failed") return `**did not run**: ${plain(s.reason ?? "")}`;
  const parts: string[] = [];
  const found = new Set(certain([...s.now, ...s.past, ...s.published]).map((f) => f.fingerprint));
  if (found.size) parts.push(`**found ${String(found.size)}** (see below)`);
  const maybe = possible(s.now).length;
  if (maybe) {
    parts.push(
      `${found.size ? "" : "none for certain; "}${count(maybe, "value")} to look at (see below)`,
    );
  }
  if (r.combined) {
    parts.push(
      `Ash combined ${count(r.combined, "commit")} into one, because an earlier one held a possible secret`,
    );
  }
  return parts.join("; ") || "none found";
}

function dependenciesCell(r: SecurityResult): string {
  const d = r.dependencies;
  if (d.status === "off") return "turned off for this project";
  if (d.status === "failed") return `**did not run**: ${plain(d.reason ?? "")}`;
  if (d.status === "nothing") return "no lockfile to read";
  const parts = [
    d.added.length ? `**adds ${String(d.added.length)}** (see below)` : "none added",
    ...(d.minor.length ? [`${String(d.minor.length)} less serious (see below)`] : []),
    ...(d.existing ? [`${String(d.existing)} already on the base`] : []),
  ];
  return parts.join("; ");
}

/** The security rows of the pull request's gate table. */
export function securityRows(r: SecurityResult): string[] {
  return [
    `| Secrets in the change | ${secretsCell(r)} |`,
    `| Known vulnerabilities in dependencies | ${dependenciesCell(r)} |`,
  ];
}

/** What the scans found, for the pull request's description, or "". */
export function securityDetails(r: SecurityResult): string {
  const s = r.secrets;
  const d = r.dependencies;
  const section = (title: string, lines: string[]): string[] =>
    lines.length ? [`**${title}**\n\n${lines.join("\n")}`] : [];
  return [
    ...section(
      "Already on the pull request's branch: treat these as leaked and replace them",
      certain(s.published).map(secretLine),
    ),
    ...section(
      "Might be secrets: check they are only placeholders",
      possible(s.now).map(secretLine),
    ),
    ...section(
      `Added vulnerabilities. To accept one, list its id in \`${DEPENDENCIES_CONFIG}\` on the base branch`,
      d.added.map(vulnerabilityLine),
    ),
    ...section("Less serious", d.minor.map(vulnerabilityLine)),
  ].join("\n\n");
}

/** One line for the run's log. */
export function securitySummary(r: SecurityResult): string {
  const words = (cell: string): string => cell.replace(/\*\*| \(see below\)/g, "");
  return `Secrets: ${words(secretsCell(r))}. Vulnerable dependencies: ${words(dependenciesCell(r))}.`;
}

/** Why the gate isn't met, to follow "because" or "After 2 fix rounds,". */
export function securityProblem(r: SecurityResult): string {
  if (certain(r.secrets.published).length)
    return "a secret is already in commits on the pull request's branch";
  if (r.dependencies.added.length)
    return "the change still adds dependencies with known vulnerabilities";
  return "Ash couldn't look the dependencies up for known vulnerabilities";
}
