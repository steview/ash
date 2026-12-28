import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, type Exec, type ExecOptions, type ExecResult } from "../util/exec.js";

export interface Mount {
  readonly source: string;
  readonly target: string;
  readonly readOnly?: boolean;
  /** A named volume rather than a host folder. */
  readonly volume?: boolean;
}

export interface ContainerSpec {
  readonly name: string;
  readonly image: string;
  readonly network?: string;
  /** Name other containers on the network use to reach this one. */
  readonly alias?: string;
  /** Let the container reach the machine running Ash by its usual name, `host.docker.internal`. */
  readonly reachHost?: boolean;
  readonly env?: Readonly<Record<string, string>>;
  /**
   * Secret environment, passed by name so values never appear on a command
   * line. The caller must also put them in the docker command's own environment.
   */
  readonly secretEnv?: readonly string[];
  readonly mounts?: readonly Mount[];
  readonly user?: string;
  readonly workdir?: string;
  readonly command?: readonly string[];
  /**
   * Runs the image as its own users, without the runtime's user mapping. For
   * services such as databases, which start as root and hand their data
   * folders to their own user: kept on the host's id they can't.
   */
  readonly imageUsers?: boolean;
}

/** The container runtimes Ash can drive through their Docker-compatible command lines. */
export type RuntimeName = "docker" | "podman";

/** What differs between runtimes. */
export interface Runtime {
  readonly name: RuntimeName;
  readonly bin: string;
  /** The network with a route out, for the egress proxy. */
  readonly outboundNetwork: string;
  /**
   * Give each run's egress proxy a network of its own for the way out instead.
   * On Podman's default network, once the proxy also joins the run's internal
   * network, that network's DNS answers first and can't resolve public names;
   * a network Ash creates resolves both.
   */
  readonly ownOutboundNetwork: boolean;
  /** Arguments that name the host for a container, where the runtime doesn't always do so itself. */
  readonly hostArgs: readonly string[];
  /** Extra arguments for every container Ash runs. */
  readonly runArgs: readonly string[];
  /** A Go template for `version --format` that prints the engine's version. */
  readonly versionFormat: string;
}

/**
 * The runtime's settings. Rootless Podman maps container users to other host
 * ids, so it keeps the host user's id inside the container instead: files the
 * worker writes in bind-mounted folders then belong to the person running Ash.
 */
export function runtimeFor(
  name: RuntimeName,
  rootless = (process.getuid?.() ?? 1000) !== 0,
): Runtime {
  if (name === "podman") {
    return {
      name,
      bin: "podman",
      outboundNetwork: "podman",
      ownOutboundNetwork: true,
      // Podman names the host in every container.
      hostArgs: [],
      runArgs: rootless ? ["--userns=keep-id"] : [],
      versionFormat: "{{.Client.Version}}",
    };
  }
  return {
    name,
    bin: "docker",
    outboundNetwork: "bridge",
    ownOutboundNetwork: false,
    // Docker Desktop and OrbStack name it themselves; Docker on Linux needs telling.
    hostArgs: ["--add-host", "host.docker.internal:host-gateway"],
    runArgs: [],
    versionFormat: "{{.Server.Version}}",
  };
}

/**
 * The container sandbox, through the `docker` command line or one compatible
 * with it. Docker Desktop, OrbStack and Colima use Docker's; Podman uses its own.
 */
export class Docker {
  private readonly bin: string;

  constructor(
    private readonly execFn: Exec,
    readonly runtime: Runtime = runtimeFor("docker"),
  ) {
    this.bin = runtime.bin;
  }

  private docker(args: readonly string[], opts?: ExecOptions): Promise<string> {
    return run(this.execFn, this.bin, args, opts);
  }

  async imageExists(tag: string): Promise<boolean> {
    const r = await this.execFn(this.bin, ["image", "inspect", tag]);
    return r.code === 0;
  }

  /** Fetches an image, unless it is here already. */
  async pull(image: string): Promise<void> {
    if (!(await this.imageExists(image))) await this.docker(["pull", "--quiet", image]);
  }

  /** Whether the runtime is installed and running. */
  async available(): Promise<boolean> {
    const r = await this.execFn(this.bin, [
      "version",
      "--format",
      this.runtime.versionFormat,
    ]).catch(() => undefined);
    return r?.code === 0;
  }

  /** Builds an image from a Containerfile on disk, with the given folder as context. */
  async buildFile(tag: string, file: string, context: string, opts?: ExecOptions): Promise<void> {
    await this.docker(["build", "--tag", tag, "--file", file, context], opts);
  }

  /** Builds an image from Containerfile text, with only the given files as context. */
  async buildText(
    tag: string,
    containerfile: string,
    buildArgs: Readonly<Record<string, string>> = {},
    opts?: ExecOptions,
    files: Readonly<Record<string, string>> = {},
  ): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), "ash-build-"));
    try {
      await writeFile(join(dir, "Containerfile"), containerfile);
      for (const [name, content] of Object.entries(files))
        await writeFile(join(dir, name), content);
      const args = Object.entries(buildArgs).flatMap(([k, v]) => ["--build-arg", `${k}=${v}`]);
      await this.docker(
        ["build", "--tag", tag, ...args, "--file", join(dir, "Containerfile"), dir],
        opts,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /**
   * Creates a named volume if needed and makes it writable by the given user.
   * It uses the same user mapping as workers: under rootless Podman's
   * keep-id, an owner set without it is a different id to the worker.
   */
  async prepareVolume(volume: string, image: string, owner: string): Promise<void> {
    await this.docker([
      "run",
      "--rm",
      ...this.runtime.runArgs,
      "--user",
      "root",
      "--mount",
      `type=volume,source=${volume},target=/volume`,
      "--entrypoint",
      "chown",
      image,
      owner,
      "/volume",
    ]);
  }

  /** A network for one run. An internal one has no route out: only a proxy on it can reach further. */
  async createNetwork(name: string, internal = false): Promise<void> {
    await this.docker([
      "network",
      "create",
      "--label",
      "ash=run",
      ...(internal ? ["--internal"] : []),
      name,
    ]);
  }

  /** Attaches a running container to another network as well. */
  async connect(network: string, container: string, alias?: string): Promise<void> {
    await this.docker([
      "network",
      "connect",
      ...(alias ? ["--alias", alias] : []),
      network,
      container,
    ]);
  }

  /** A container's output so far. */
  async logs(name: string): Promise<string> {
    const r = await this.execFn(this.bin, ["logs", name]);
    return r.stdout + r.stderr;
  }

  async removeNetwork(name: string): Promise<void> {
    await this.execFn(this.bin, ["network", "rm", name]);
  }

  /** Starts a container in the background. */
  async start(spec: ContainerSpec): Promise<void> {
    await this.docker([
      "run",
      "--detach",
      "--label",
      "ash=run",
      ...(spec.imageUsers ? [] : this.runtime.runArgs),
      ...(spec.reachHost ? this.runtime.hostArgs : []),
      ...containerArgs(spec),
    ]);
  }

  /** Runs a container to completion and returns how it ended. */
  /**
   * Runs a container to completion and returns how it ended. A timeout
   * removes the container itself: stopping only the `docker run` client can
   * leave the container working on long after the limit.
   */
  async run(spec: ContainerSpec, opts: ExecOptions = {}): Promise<ExecResult> {
    const { timeoutMs, ...rest } = opts;
    const state = { timedOut: false };
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            state.timedOut = true;
            void this.remove(spec.name);
          }, timeoutMs);
    try {
      const r = await this.execFn(
        this.bin,
        [
          "run",
          "--rm",
          "--label",
          "ash=run",
          ...(spec.imageUsers ? [] : this.runtime.runArgs),
          ...(spec.reachHost ? this.runtime.hostArgs : []),
          ...containerArgs(spec),
        ],
        rest,
      );
      return { ...r, timedOut: state.timedOut || r.timedOut };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async remove(name: string): Promise<void> {
    await this.execFn(this.bin, ["rm", "--force", "--volumes", name]);
  }

  /** Runs a command in a running container until it succeeds, or throws after the timeout. */
  async waitUntil(name: string, command: string, timeoutMs = 60_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const r = await this.execFn(this.bin, ["exec", name, "sh", "-c", command]);
      if (r.code === 0) return;
      if (Date.now() > deadline) {
        throw new Error(`${name} was not ready after ${String(timeoutMs / 1000)}s: ${command}`);
      }
      await new Promise((res) => setTimeout(res, 1000));
    }
  }
}

/** The `docker run` arguments for a container, in a stable order. */
export function containerArgs(spec: ContainerSpec): string[] {
  const args = ["--name", spec.name];
  if (spec.network) args.push("--network", spec.network);
  if (spec.alias) args.push("--network-alias", spec.alias);
  if (spec.user) args.push("--user", spec.user);
  if (spec.workdir) args.push("--workdir", spec.workdir);
  for (const [k, v] of Object.entries(spec.env ?? {})) args.push("--env", `${k}=${v}`);
  for (const k of spec.secretEnv ?? []) args.push("--env", k);
  for (const m of spec.mounts ?? []) {
    const type = m.volume ? "volume" : "bind";
    args.push(
      "--mount",
      `type=${type},source=${m.source},target=${m.target}${m.readOnly ? ",readonly" : ""}`,
    );
  }
  args.push(spec.image, ...(spec.command ?? []));
  return args;
}
