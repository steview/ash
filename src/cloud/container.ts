/**
 * The project's container inside a cloud session. Claude creates the machine
 * a session runs on and doesn't let anyone replace its image. So with
 * `cloud.container: true`, Ash's scripts build the project's Containerfile on
 * that machine, start the services beside it, and run the project's commands
 * in it through `/ash/run`. The agent itself stays outside, and edits the same
 * files.
 */

import type { Config } from "../project/config.js";
import { parseServices, workerEnvFromServices, type Service } from "../project/services.js";
import { isShared, readShared } from "../project/shared.js";
import { ashLayer, hash } from "../docker/images.js";

/** Its input's name in a step: the script that builds and starts everything. */
export const CONTAINER_INPUT = "container.sh";

const PROJECT = "ash-project";
const NETWORK = "ash";
/** The project's user in the container, as on a machine where Ash runs as root. Never root. */
const USER = "1000";

/** Quotes a value for the shell. */
const q = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;
const b64 = (text: string): string => Buffer.from(text).toString("base64");

/**
 * The images from elsewhere that a Containerfile builds on, written as its
 * `FROM` lines resolve with the defaults of the `ARG`s above them.
 */
export function baseImages(containerfile: string): string[] {
  const args = new Map<string, string>();
  const stages = new Set<string>();
  const images = new Set<string>();
  const text = containerfile.replace(/^\s*#.*\r?\n/gm, "").replace(/\\[ \t]*\r?\n/g, " ");
  const resolve = (value: string): string =>
    value.replace(
      /\$(?:\{(\w+)(?::-([^}]*))?\}|(\w+))/g,
      (_all, braced: string | undefined, fallback: string | undefined, bare: string | undefined) =>
        args.get(braced ?? bare ?? "") ?? fallback ?? "",
    );
  for (const line of text.split(/\r?\n/)) {
    const [word = "", ...rest] = line.trim().split(/\s+/);
    if (/^arg$/i.test(word) && !stages.size && !images.size) {
      for (const pair of rest) {
        const at = pair.indexOf("=");
        if (at > 0)
          args.set(pair.slice(0, at), resolve(pair.slice(at + 1).replace(/^(["'])(.*)\1$/, "$2")));
      }
    }
    if (!/^from$/i.test(word)) continue;
    const [image = "", as = "", name = ""] = rest.filter((r) => !r.startsWith("--"));
    const from = resolve(image);
    if (from && from !== "scratch" && !stages.has(from.toLowerCase())) images.add(from);
    if (/^as$/i.test(as)) stages.add(name.toLowerCase());
  }
  return [...images];
}

/** Whether a Containerfile takes files from the folder it is built in. */
export const usesContext = (containerfile: string): boolean =>
  /^\s*(COPY|ADD)\s+(?!.*--from=)|--mount=\S*type=bind(?!\S*from=)/im.test(containerfile);

/** Where the image's text comes from, and the folder its `COPY` lines can use. */
export interface ImageSource {
  containerfile: string;
  /** A folder of the repository at the base commit. Not set when the file is shared from outside it. */
  context?: string;
}

/** Checks that a cloud session can build an image Ash only sends as text. */
export function buildableInCloud(source: ImageSource, path: string): void {
  if (source.context === undefined && usesContext(source.containerfile))
    throw new Error(
      `${path} is shared from outside the repository and copies files from its folder. Cloud sessions only get the Containerfile itself: put it and those files in the repository, or fetch them in the Containerfile`,
    );
}

/**
 * The part that builds the image and leaves its name in $image. It expects
 * $repo and $commit. Claude's network proxy signs HTTPS traffic with its own
 * certificate, which the images don't know. So each base image gets a copy
 * that trusts what this machine trusts, and the build uses the copies in their
 * place: the Containerfile itself doesn't change.
 */
function buildScript(source: ImageSource): string {
  const layer = [
    "ARG STACK",
    "FROM $STACK",
    ashLayer(),
    "ENV HOME=/home/ash",
    "WORKDIR /workspace",
    "USER ash",
    "",
  ].join("\n");
  const trust = [
    "ARG BASE",
    "FROM $BASE",
    "COPY ca.crt /etc/ssl/certs/ash-certificates.crt",
    "COPY ca.crt /usr/local/share/ca-certificates/ash-extra-ca.crt",
    `ENV ${[
      "SSL_CERT_FILE",
      "CURL_CA_BUNDLE",
      "GIT_SSL_CAINFO",
      "NODE_EXTRA_CA_CERTS",
      "CARGO_HTTP_CAINFO",
      "REQUESTS_CA_BUNDLE",
      "PIP_CERT",
    ]
      .map((name) => `${name}=/etc/ssl/certs/ash-certificates.crt`)
      .join(" ")}`,
    "",
  ].join("\n");
  const needsContext = usesContext(source.containerfile);
  return `
if ! docker info >/dev/null 2>&1; then
  nohup dockerd >/tmp/ash-dockerd.log 2>&1 </dev/null &
  dockerd_pid=$!
  for _ in $(seq 60); do docker info >/dev/null 2>&1 && break; sleep 0.5; done
  docker info >/dev/null 2>&1 || { tail -n 5 /tmp/ash-dockerd.log; fail "Docker didn't start"; }
fi
# What this machine trusts: its own store, and the session's extra certificate if that isn't in it.
trusted="$(mktemp)"
cat /etc/ssl/certs/ca-certificates.crt > "$trusted" 2>/dev/null || true
extra="\${NODE_EXTRA_CA_CERTS:-}"
if [ -s "$extra" ] && ! grep -qF -- "$(tail -n 3 "$extra" | head -n 1)" "$trusted"; then cat "$extra" >> "$trusted"; fi
image="ash-project:${hash(source.containerfile, layer, trust).slice(0, 16)}-$(sha256sum "$trusted" | cut -c1-8)"
${needsContext ? `image="$image-$(git -c safe.directory="$repo" -C "$repo" rev-parse "$commit:"${q(source.context ?? "")} | cut -c1-16)"\n` : ""}\
if ! docker image inspect "$image" >/dev/null 2>&1; then
  build="$(mktemp -d)"
  mkdir "$build/context" "$build/trust"
${needsContext ? `  git -c safe.directory="$repo" -C "$repo" archive "$commit:"${q(source.context ?? "")} | tar -x -C "$build/context"\n` : ""}\
  echo ${b64(source.containerfile)} | base64 -d > "$build/Containerfile"
  echo ${b64(trust)} | base64 -d > "$build/trust/Dockerfile"
  echo ${b64(layer)} | base64 -d > "$build/Layer"
  contexts=()
  if [ -s "$trusted" ]; then
    # Readable by the container's own user, whom a copy of a private file would lock out.
    install -m 644 "$trusted" "$build/trust/ca.crt"
    n=0
    for base in ${baseImages(source.containerfile).map(q).join(" ")}; do
      n=$((n + 1))
      docker build --tag "ash-base:$n" --build-arg "BASE=$base" "$build/trust" \\
        || fail "The base image $base couldn't be fetched"
      contexts+=(--build-context "$base=docker-image://ash-base:$n")
    done
  fi
  docker build --tag ash-stack \${contexts[@]+"\${contexts[@]}"} --file "$build/Containerfile" "$build/context" \\
    || fail "The project's image didn't build"
  docker build --tag "$image" --build-arg STACK=ash-stack --file "$build/Layer" "$build/context" \\
    || fail "Ash's layer on the project's image didn't build"
  rm -rf "$build"
fi
rm -f "$trusted"
`;
}

/** What the project's container runs with, besides its image. */
export interface ContainerSetup {
  source: ImageSource;
  /** The commit whose files the image is built from. */
  base: string;
  services: readonly Service[];
  config: Pick<Config, "env" | "caches">;
  ticket: string;
}

/**
 * The step's script, run by Ash's start script, and again by /ash/run if the
 * session's machine was paused and lost its containers. It logs to
 * container.log and leaves the reason it failed in container-error.
 */
export function containerScript(setup: ContainerSetup): string {
  const { services, config } = setup;
  const envArgs = (env: Readonly<Record<string, string>>): string =>
    Object.entries(env)
      .map(([k, v]) => ` --env ${q(`${k}=${v}`)}`)
      .join("");
  const starts = services.map((s) => {
    const name = q(`ash-service-${s.name}`);
    return `docker run --detach --name ${name} --network ${NETWORK} --network-alias ${q(s.name)}${envArgs(s.env)} ${q(s.image)} \\
  || fail ${q(`The service ${s.name} didn't start`)}
${
  s.ready
    ? `ready=false
for _ in $(seq 60); do
  if docker exec ${name} sh -c ${q(s.ready)} >/dev/null 2>&1; then ready=true; break; fi
  sleep 1
done
if [ "$ready" = false ]; then docker logs --tail 5 ${name}; fail ${q(`The service ${s.name} was not ready after 60s`)}; fi
`
    : ""
}`;
  });
  const names = [PROJECT, ...services.map((s) => `ash-service-${s.name}`)].map(q).join(" ");
  const env = { ...workerEnvFromServices(services), ...config.env, ASH_TICKET: setup.ticket };
  return `#!/usr/bin/env bash
# Ash: builds the project's image and starts it, with its services, in this session.
set -euo pipefail
ash="\${ASH_DIR:-/ash}"
repo="$(head -n 1 "$ash/step")"
commit=${q(setup.base)}
exec >>"$ash/container.log" 2>&1
fail() { echo "$1"; echo "$1" > "$ash/container-error"; exit 1; }
trap 'code=$?; if [ "$code" != 0 ] && [ ! -s "$ash/container-error" ]; then echo "Line $LINENO of its set-up failed" > "$ash/container-error"; fi' EXIT
rm -f "$ash/container-error"
${buildScript(setup.source)}
image_seconds=$SECONDS
docker rm --force --volumes ${names} >/dev/null 2>&1 || true
docker network inspect ${NETWORK} >/dev/null 2>&1 || docker network create ${NETWORK}
${starts.join("")}\
docker run --detach --init --name ${PROJECT} --network ${NETWORK} --workdir /workspace \\
  --mount "type=bind,source=$repo,target=/workspace" \\
  --mount "type=bind,source=$ash/in,target=/ash/in,readonly" \\
  --mount "type=bind,source=$ash/out,target=/ash/out"${envArgs(env)} \\
  --entrypoint sh "$image" -c 'while :; do sleep 3600; done' || fail "The project's container didn't start"
${config.caches
  .map(
    (path) =>
      `docker exec --user root ${PROJECT} sh -c 'mkdir -p "$1" && chown ${USER}:${USER} "$1"' sh ${q(path)}\n`,
  )
  .join(
    "",
  )}echo "Ash: the container was ready after \${SECONDS}s, \${image_seconds}s of it for the image"
`;
}

/** How long its container took to start, from a session's container.log. */
export const containerReady = (log: string): string | undefined =>
  /^Ash: (the container was ready after .*)$/m.exec(log)?.[1];

/** The step's script and its services, from the project's own files at the base commit. */
export async function containerFor(
  config: Config,
  opts: {
    base: string;
    ticket: string;
    /** A file's text at the base commit, or "" if it isn't there. */
    fileAt: (path: string) => Promise<string>;
    env: NodeJS.ProcessEnv;
    /** False where the session only reads, and needs no database or other service. */
    services: boolean;
  },
): Promise<{ script: string; services: Service[] }> {
  const { image } = config;
  const source: ImageSource = isShared(image)
    ? { containerfile: await readShared(image, opts.env) }
    : { containerfile: await opts.fileAt(image), context: ".ash" };
  if (!source.containerfile.trim()) throw new Error(noStackImage(config));
  buildableInCloud(source, image);
  const services = opts.services ? parseServices(await opts.fileAt(config.services)) : [];
  const script = containerScript({
    source,
    base: opts.base,
    services,
    config,
    ticket: opts.ticket,
  });
  return { script, services };
}

export const noStackImage = (config: Config): string =>
  `No stack image: ${config.image} is missing on ${config.base}. Run \`ash init\` in the project's checkout and get what it writes onto ${config.base}, or set "image" in .ash/config.yml.`;

/** /ash/run: runs one command in the project's container, from the same folder of the checkout. */
export const RUN_SCRIPT = `#!/usr/bin/env bash
# Runs a command in the project's container. For example: /ash/run .ash/check
set -uo pipefail
ash="\${ASH_DIR:-/ash}"
repo="$(cd "$(head -n 1 "$ash/step")" && pwd -P)"
if [ "$#" = 0 ]; then echo "Give /ash/run a command, such as: /ash/run .ash/check" >&2; exit 2; fi
here="$(pwd -P)"
case "$here/" in
  "$repo"/*) dir="/workspace\${here#"$repo"}" ;;
  *) dir=/workspace ;;
esac
if [ "$(docker inspect --format '{{.State.Running}}' ${PROJECT} 2>/dev/null)" != true ]; then
  bash "$ash/in/${CONTAINER_INPUT}" || {
    echo "Ash: the project's container isn't running: $(cat "$ash/container-error"). See $ash/container.log" >&2
    exit 125
  }
fi
# The agent's own user made these, and the container's user has to be able to change them.
find "$repo" "$ash/out" ! -user ${USER} -exec chown -h ${USER}:${USER} {} +
exec docker exec --interactive --workdir "$dir" \\
  \${ASH_BASE:+--env "ASH_BASE=$ASH_BASE"} \${ASH_ROLE:+--env "ASH_ROLE=$ASH_ROLE"} ${PROJECT} "$@"
`;

/** What agents are told about it, after the note on cloud sessions. */
export function containerNote(check: string, image: string): string {
  return `## The project's container

The project's tools and services are in a container on this machine, built from \`${image}\`. Your own shell is outside it, and may have other versions of the same tools, or none.

- Put \`/ash/run\` before every command that uses the project's tools: builds, tests, formatters, package managers, and the check, \`/ash/run ${check}\`. It runs in the folder you are in. For several commands at once, use \`/ash/run sh -c '…'\`.
- Read and edit files, search, and use git as usual, without it. The container sees the same files.
- Don't run the project's tools outside the container, install any there, or use \`docker\` yourself. Results from outside don't count: Ash runs its checks in the container.
- In your summary, name commands without \`/ash/run\`.`;
}

/**
 * The script for the cloud environment's "Setup script" box. Claude keeps what
 * it leaves on disk for later sessions, so they find the image built. A
 * session builds what is missing itself, so nothing here may stop one.
 */
export function setupScript(p: { source: ImageSource; services: readonly Service[] }): string {
  const images = p.services.map((s) => q(s.image)).join(" ");
  return `#!/usr/bin/env bash
# Made by \`ash cloud-setup-script\`. Builds the project's image ahead of time, so
# that sessions start faster. Make it again when the Containerfile or services change.
(
set -euo pipefail
fail() { echo "Ash: $1"; exit 1; }
dockerd_pid=""
# Stops Docker cleanly at the end, so that what is kept on disk is whole.
trap 'if [ -n "$dockerd_pid" ]; then kill "$dockerd_pid"; wait "$dockerd_pid" || true; fi' EXIT
repo=""
for d in "$PWD" /home/user/* "$HOME"/*; do
  if [ -d "$d/.git" ] && [ -d "$d/.ash" ]; then repo="$d"; break; fi
done
${p.source.context !== undefined && usesContext(p.source.containerfile) ? '[ -n "$repo" ] || fail "The repository\'s clone wasn\'t found"\n' : ""}\
commit=HEAD
${buildScript(p.source)}
${images ? `for i in ${images}; do docker pull --quiet "$i"; done\n` : ""}\
)
[ "$?" = 0 ] || echo "Ash: the image isn't ready ahead of time. Each session will build it."
exit 0
`;
}
