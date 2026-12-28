/* global process, console, URL, Buffer */
/**
 * Ash's egress proxy. It runs in its own container, the only one on a run's
 * private network that can reach the internet, and lets workers reach only
 * the hosts on the allowlist. Plain Node with no dependencies, so it runs in
 * a stock Node image.
 *
 * Environment:
 *   ASH_EGRESS_ALLOW     comma-separated hosts; "*.example.com" also matches subdomains,
 *                        and "example.com:8443" allows only that port
 *   ASH_EGRESS_MODE      "enforce" blocks other hosts; "log" lets them through and logs them
 *   ASH_EGRESS_UPSTREAM  optional http://host:port proxy to send everything through
 *   ASH_EGRESS_DIRECT    comma-separated hosts to reach without the upstream proxy
 *   ASH_EGRESS_PORT      port to listen on (default 3128)
 *   ASH_EGRESS_START     "1" to start listening (Ash sets it)
 *
 * Every decision is one JSON line on stdout: {"host","port","allowed","listed"}.
 */
import { createServer, request as httpRequest } from "node:http";
import { connect } from "node:net";

/** Whether a host is on the list. Entries are exact hosts or "*.domain", with ":port" to allow only that port. */
export function isListed(host, allow, port) {
  const h = host.toLowerCase().replace(/\.$/, "");
  return allow.some((entry) => {
    const { host: e, port: only } = splitHostPort(entry.trim().toLowerCase(), undefined);
    if (!e || (only !== undefined && only !== port)) return false;
    if (e.startsWith("*.")) return h === e.slice(2) || h.endsWith(e.slice(1));
    return h === e;
  });
}

/** Splits "host:port" (or "[v6]:port") with a default port. */
export function splitHostPort(text, fallback) {
  const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(text) ?? /^([^:]+)(?::(\d+))?$/.exec(text);
  if (!m) return { host: text, port: fallback };
  return { host: m[1], port: m[2] ? Number(m[2]) : fallback };
}

/**
 * Starts the proxy. Returns the server; `log` receives each decision.
 * @param {{ allow: string[], mode: "enforce" | "log", upstream?: string, direct?: string[], port?: number, log?: (e: object) => void }} opts
 */
export function startProxy(opts) {
  const log = opts.log ?? ((e) => console.log(JSON.stringify(e)));
  const proxy = opts.upstream ? new URL(opts.upstream) : undefined;
  const upstreamFor = (host) => (isListed(host, opts.direct ?? []) ? undefined : proxy);
  const decide = (host, port) => {
    const listed = isListed(host, opts.allow, port);
    const allowed = listed || opts.mode === "log";
    log({ host, port, allowed, listed });
    return allowed;
  };
  const refuse = (socket, host) => {
    socket.end(
      `HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nAsh's egress allowlist doesn't include ${host}. Add it to egress.allow in .ash/config.yml.\n`,
    );
  };

  const server = createServer((req, res) => {
    let target;
    try {
      target = new URL(req.url ?? "");
    } catch {
      res.writeHead(400).end("Ash's egress proxy only forwards absolute URLs.\n");
      return;
    }
    const port = Number(target.port || 80);
    if (target.protocol !== "http:" || !decide(target.hostname, port)) {
      res
        .writeHead(403, { "Content-Type": "text/plain" })
        .end(`Ash's egress allowlist doesn't include ${target.hostname}.\n`);
      return;
    }
    const upstream = upstreamFor(target.hostname);
    const via = upstream
      ? { host: upstream.hostname, port: Number(upstream.port || 80), path: target.href }
      : { host: target.hostname, port, path: target.pathname + target.search };
    const out = httpRequest({ ...via, method: req.method, headers: req.headers }, (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    });
    out.on("error", () => res.writeHead(502).end());
    req.pipe(out);
  });

  server.on("connect", (req, socket, head) => {
    const { host, port } = splitHostPort(req.url ?? "", 443);
    socket.on("error", () => socket.destroy());
    if (!decide(host, port)) {
      refuse(socket, host);
      return;
    }
    const tunnel = (remote) => {
      remote.on("error", () => socket.destroy());
      if (head.length) remote.write(head);
      remote.pipe(socket);
      socket.pipe(remote);
    };
    const upstream = upstreamFor(host);
    if (!upstream) {
      const remote = connect(port, host, () => {
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        tunnel(remote);
      });
      remote.on("error", () => socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"));
      return;
    }
    const remote = connect(Number(upstream.port || 80), upstream.hostname, () => {
      remote.write(
        `CONNECT ${host}:${String(port)} HTTP/1.1\r\nHost: ${host}:${String(port)}\r\n\r\n`,
      );
    });
    remote.on("error", () => socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"));
    let reply = Buffer.alloc(0);
    const onData = (chunk) => {
      reply = Buffer.concat([reply, chunk]);
      const end = reply.indexOf("\r\n\r\n");
      if (end < 0) return;
      remote.off("data", onData);
      if (!/^HTTP\/1\.[01] 200/.test(reply.toString("latin1"))) {
        socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
        remote.destroy();
        return;
      }
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      const rest = reply.subarray(end + 4);
      if (rest.length) socket.write(rest);
      tunnel(remote);
    };
    remote.on("data", onData);
  });

  server.listen(opts.port ?? 3128);
  return server;
}

// Ash starts it with `node --eval`, so it can't tell it is the main module: Ash sets this instead.
if (process.env.ASH_EGRESS_START === "1") {
  const mode = process.env.ASH_EGRESS_MODE === "log" ? "log" : "enforce";
  startProxy({
    allow: (process.env.ASH_EGRESS_ALLOW ?? "").split(","),
    mode,
    ...(process.env.ASH_EGRESS_UPSTREAM ? { upstream: process.env.ASH_EGRESS_UPSTREAM } : {}),
    direct: (process.env.ASH_EGRESS_DIRECT ?? "").split(","),
    port: Number(process.env.ASH_EGRESS_PORT ?? 3128),
  });
}
