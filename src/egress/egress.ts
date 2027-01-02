/**
 * The hosts a worker may reach through Ash's egress proxy, and how Ash wires
 * the proxy into a run. The proxy itself is `egress/proxy.js`.
 */

/** Package registries and code hosts that most stacks fetch from while building and testing. */
export const REGISTRY_HOSTS: readonly string[] = [
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "repo.yarnpkg.com",
  "pypi.org",
  "files.pythonhosted.org",
  "proxy.golang.org",
  "sum.golang.org",
  "index.crates.io",
  "static.crates.io",
  "crates.io",
  "rubygems.org",
  "index.rubygems.org",
  "repo.maven.apache.org",
  "repo1.maven.org",
  "api.nuget.org",
  "github.com",
  "codeload.github.com",
  "objects.githubusercontent.com",
  "raw.githubusercontent.com",
];

/** The proxy's name on a run's private network, and its port. */
export const PROXY_ALIAS = "ash-egress";
export const PROXY_PORT = 3128;
export const PROXY_IMAGE = "docker.io/library/node:22-alpine";

/** Everything a run's workers may reach: Ash's defaults, the agents' hosts and the project's own. */
export function allowList(
  agentHosts: readonly string[],
  projectHosts: readonly string[],
): string[] {
  return [...new Set([...REGISTRY_HOSTS, ...agentHosts, ...projectHosts])];
}

/** Environment that sends a worker's traffic through the proxy, except to the run's services. */
export function proxyEnv(services: readonly string[]): Record<string, string> {
  const url = `http://${PROXY_ALIAS}:${String(PROXY_PORT)}`;
  const noProxy = ["localhost", "127.0.0.1", "::1", ...services].join(",");
  return {
    HTTP_PROXY: url,
    HTTPS_PROXY: url,
    http_proxy: url,
    https_proxy: url,
    // Node's own fetch, which corepack uses too, takes no notice of these without it.
    NODE_USE_ENV_PROXY: "1",
    NO_PROXY: noProxy,
    no_proxy: noProxy,
  };
}

export interface EgressEvent {
  host: string;
  port: number;
  allowed: boolean;
  listed: boolean;
}

/** Reads the proxy's log: the hosts it blocked, and in log mode the unlisted hosts it let through. */
export function summariseEgress(log: string): { blocked: string[]; unlisted: string[] } {
  const blocked = new Set<string>();
  const unlisted = new Set<string>();
  for (const line of log.split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    try {
      const e = JSON.parse(line) as EgressEvent;
      if (!e.allowed) blocked.add(e.host);
      else if (!e.listed) unlisted.add(e.host);
    } catch {
      // not one of the proxy's lines
    }
  }
  return { blocked: [...blocked].sort(), unlisted: [...unlisted].sort() };
}
