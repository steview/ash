import { createHash } from "node:crypto";
import type { AgentProvider } from "../agents/types.js";

/** Ash's own layer, added to every worker: git, a non-root user and the run folders. */
export function ashLayer(): string {
  return [
    "USER root",
    "RUN if ! command -v git >/dev/null; then \\",
    "      apt-get update && apt-get install -y --no-install-recommends git ca-certificates \\",
    "      && rm -rf /var/lib/apt/lists/*; fi",
    "ARG ASH_UID=1000",
    "ARG ASH_GID=1000",
    "RUN (getent group $ASH_GID >/dev/null || groupadd -g $ASH_GID ash) \\",
    "  && (id ash >/dev/null 2>&1 || useradd -o -u $ASH_UID -g $ASH_GID -d /home/ash -s /bin/sh ash) \\",
    "  && mkdir -p /workspace /ash/in /ash/out /home/ash \\",
    "  && chown $ASH_UID:$ASH_GID /workspace /ash/out /home/ash",
  ].join("\n");
}

/** File name of an extra CA certificate placed in the worker build context. */
export const EXTRA_CA_FILE = "ash-extra-ca.crt";

/**
 * Trusts an extra certificate authority, for networks whose proxy inspects TLS.
 * Covers the system store plus the tools that keep their own: Node, Cargo, Git.
 */
export function extraCaLayer(): string {
  const target = `/usr/local/share/ca-certificates/${EXTRA_CA_FILE}`;
  return [
    `COPY ${EXTRA_CA_FILE} ${target}`,
    // The copy keeps the file's mode, and the worker's own user has to read it.
    `RUN chmod 0644 ${target} \\`,
    "  && if command -v update-ca-certificates >/dev/null; then update-ca-certificates; fi",
    `ENV NODE_EXTRA_CA_CERTS=${target} \\`,
    "    SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \\",
    "    CARGO_HTTP_CAINFO=/etc/ssl/certs/ca-certificates.crt \\",
    "    GIT_SSL_CAINFO=/etc/ssl/certs/ca-certificates.crt",
  ].join("\n");
}

/** A finished worker image that also trusts an extra certificate authority. Needs no network to build. */
export const trustingContainerfile = (workerImage: string): string =>
  [`FROM ${workerImage}`, "USER root", extraCaLayer(), "USER ash", ""].join("\n");

/** The worker image's Containerfile: the project's stack, then the agent, then Ash. */
export function workerContainerfile(
  stackImage: string,
  agent: AgentProvider,
  opts: { extraCa?: boolean } = {},
): string {
  return [
    `FROM ${stackImage}`,
    "USER root",
    opts.extraCa ? extraCaLayer() : "",
    agent.imageLayer(),
    ashLayer(),
    "ENV HOME=/home/ash",
    "WORKDIR /workspace",
    "USER ash",
    "",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

export function hash(...parts: readonly string[]): string {
  const h = createHash("sha256");
  for (const p of parts) h.update(p).update("\0");
  return h.digest("hex");
}
