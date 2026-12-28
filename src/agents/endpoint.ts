/** The name containers use for the machine that runs them. */
export const HOST_ALIAS = "host.docker.internal";

/** Whether a URL's host is the machine it is used on, which inside a container is the container. */
function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "[::1]" || /^127\./.test(hostname);
}

/** A model server's address as a container reaches it: this machine's loopback becomes the host. */
export function fromContainer(url: string): string {
  const u = new URL(url);
  if (isLoopback(u.hostname)) u.hostname = HOST_ALIAS;
  return u.href.replace(/\/$/, "");
}

/** The one host and port a worker may reach for a model server, for the egress allowlist. */
export function endpointHost(url: string): string {
  const u = new URL(fromContainer(url));
  return `${u.hostname}:${u.port || (u.protocol === "https:" ? "443" : "80")}`;
}

/** Whether an allowlist entry is on the machine running Ash. */
export function onHost(entry: string): boolean {
  return entry === HOST_ALIAS || entry.startsWith(`${HOST_ALIAS}:`);
}
