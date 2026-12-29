import { readFile } from "node:fs/promises";
import { HOST_ALIAS } from "../agents/endpoint.js";
import type { Docker } from "../docker/docker.js";
import { PROXY_ALIAS, PROXY_IMAGE, PROXY_PORT } from "./egress.js";

const EGRESS_SCRIPT = new URL("../../egress/proxy.js", import.meta.url);

/**
 * The proxy the egress proxy should go through, from Ash's own environment.
 * One on this machine's loopback can't be reached from a container, so it is skipped.
 */
export function upstreamProxy(env: NodeJS.ProcessEnv): { url?: string; skipped?: string } {
  const url = env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy;
  if (!url) return {};
  try {
    const host = new URL(url).hostname;
    if (host === "localhost" || host.startsWith("127.") || host === "[::1]")
      return { skipped: url };
  } catch {
    return { skipped: url };
  }
  return { url };
}

/**
 * Starts an egress proxy: on a network that can reach the internet, and on a
 * private network as `ash-egress`, the only way out for the containers there.
 */
export async function startEgress(
  docker: Docker,
  opts: {
    name: string;
    /** The private network the proxy serves. */
    network: string;
    /** The proxy's own way out, on runtimes that need one for each run. */
    outbound: string;
    allow: readonly string[];
    mode: string;
    /** Let the proxy reach the machine running Ash, for a model server there. */
    reachHost: boolean;
    env: NodeJS.ProcessEnv;
    log: (line: string) => void;
  },
): Promise<void> {
  const upstream = upstreamProxy(opts.env);
  if (upstream.skipped)
    opts.log(`Egress: not chaining to ${upstream.skipped}, which only this machine can reach`);
  await docker.start({
    name: opts.name,
    image: PROXY_IMAGE,
    network: docker.runtime.ownOutboundNetwork ? opts.outbound : docker.runtime.outboundNetwork,
    reachHost: opts.reachHost,
    env: {
      ASH_EGRESS_ALLOW: opts.allow.join(","),
      ASH_EGRESS_MODE: opts.mode,
      ASH_EGRESS_PORT: String(PROXY_PORT),
      ASH_EGRESS_START: "1",
      ...(upstream.url ? { ASH_EGRESS_UPSTREAM: upstream.url } : {}),
      ASH_EGRESS_DIRECT: HOST_ALIAS,
    },
    // The source goes in as an argument, not a mount, so it works when Ash
    // itself runs in a container and the host can't see Ash's files.
    command: ["node", "--input-type=module", "--eval", await readFile(EGRESS_SCRIPT, "utf8")],
  });
  await docker.connect(opts.network, opts.name, PROXY_ALIAS);
}
