import { createServer, type Server } from "node:http";
import { connect, createServer as createTcpServer, type AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
// The proxy is plain JavaScript so that it runs in a stock Node image.
// @ts-expect-error -- no type declarations for egress/proxy.js
import { isListed, splitHostPort, startProxy } from "../egress/proxy.js";
import { allowList, proxyEnv, summariseEgress } from "../src/egress/egress.js";
import { parseConfig } from "../src/project/config.js";
import { upstreamProxy } from "../src/egress/start.js";

type Start = (opts: {
  allow: string[];
  mode: "enforce" | "log";
  port: number;
  log: (e: object) => void;
  upstream?: string;
  direct?: string[];
}) => Server;
const listed = isListed as (host: string, allow: string[], port?: number) => boolean;
const split = splitHostPort as (text: string, port: number) => { host: string; port: number };

const servers: { close: () => void }[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

const portOf = (s: { address: () => unknown }): number => (s.address() as AddressInfo).port;
const listening = (s: Server | ReturnType<typeof createTcpServer>): Promise<void> =>
  new Promise((resolve) => {
    if (s.listening) resolve();
    else
      s.once("listening", () => {
        resolve();
      });
  });

async function proxy(allow: string[], mode: "enforce" | "log") {
  const events: object[] = [];
  const server = (startProxy as Start)({ allow, mode, port: 0, log: (e) => events.push(e) });
  servers.push(server);
  await listening(server);
  return { port: portOf(server), events };
}

/** Sends CONNECT and returns the proxy's status line and, if it opened, what the far end echoed. */
function tunnel(proxyPort: number, target: string): Promise<{ status: string; echo: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect(proxyPort, "127.0.0.1", () => {
      socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
    });
    let data = "";
    let sent = false;
    socket.on("data", (chunk: Buffer) => {
      data += chunk.toString();
      const end = data.indexOf("\r\n\r\n");
      if (end < 0) return;
      const status = data.slice(0, data.indexOf("\r\n"));
      if (!status.includes(" 200 ")) {
        socket.destroy();
        resolve({ status, echo: "" });
        return;
      }
      if (!sent) {
        sent = true;
        socket.write("ping");
      }
      const echo = data.slice(end + 4);
      if (echo === "ping") {
        socket.destroy();
        resolve({ status, echo });
      }
    });
    socket.on("error", reject);
  });
}

describe("egress proxy", () => {
  it("matches exact hosts and wildcard subdomains", () => {
    expect(listed("api.anthropic.com", ["api.anthropic.com"])).toBe(true);
    expect(listed("API.Anthropic.com.", ["api.anthropic.com"])).toBe(true);
    expect(listed("evil-api.anthropic.com", ["api.anthropic.com"])).toBe(false);
    expect(listed("a.b.example.com", ["*.example.com"])).toBe(true);
    expect(listed("example.com", ["*.example.com"])).toBe(true);
    expect(listed("notexample.com", ["*.example.com"])).toBe(false);
    expect(listed("x.com", [""])).toBe(false);
    // An entry with a port allows only that port.
    expect(listed("host.docker.internal", ["host.docker.internal:11434"], 11434)).toBe(true);
    expect(listed("host.docker.internal", ["host.docker.internal:11434"], 4274)).toBe(false);
    expect(listed("host.docker.internal", ["host.docker.internal:11434"])).toBe(false);
    expect(listed("a.example.com", ["*.example.com:8443"], 8443)).toBe(true);
    expect(listed("api.anthropic.com", ["api.anthropic.com"], 443)).toBe(true);
    expect(split("[::1]:8443", 443)).toEqual({ host: "::1", port: 8443 });
    expect(split("pypi.org", 443)).toEqual({ host: "pypi.org", port: 443 });
  });

  it("tunnels to an allowed host and refuses others, logging each", async () => {
    const echo = createTcpServer((s) => s.pipe(s)).listen(0, "127.0.0.1");
    servers.push(echo);
    await listening(echo);
    const target = `127.0.0.1:${String(portOf(echo))}`;

    const strict = await proxy(["127.0.0.1"], "enforce");
    expect(await tunnel(strict.port, target)).toEqual({
      status: "HTTP/1.1 200 Connection Established",
      echo: "ping",
    });
    expect((await tunnel(strict.port, `localhost:${String(portOf(echo))}`)).status).toContain(
      "403",
    );
    expect(strict.events).toEqual([
      { host: "127.0.0.1", port: portOf(echo), allowed: true, listed: true },
      { host: "localhost", port: portOf(echo), allowed: false, listed: false },
    ]);

    const loose = await proxy([], "log");
    expect((await tunnel(loose.port, target)).echo).toBe("ping");
    expect(loose.events).toEqual([
      { host: "127.0.0.1", port: portOf(echo), allowed: true, listed: false },
    ]);
  });

  it("skips the upstream proxy only for direct hosts", async () => {
    const echo = createTcpServer((s) => s.pipe(s)).listen(0, "127.0.0.1");
    // An upstream that refuses everything, so only a direct connection gets through.
    const upstream = createServer().on("connect", (_req, s) =>
      s.end("HTTP/1.1 403 Forbidden\r\n\r\n"),
    );
    upstream.listen(0, "127.0.0.1");
    servers.push(echo, upstream);
    await Promise.all([listening(echo), listening(upstream)]);
    const status = async (direct: string[]): Promise<string> => {
      const server = (startProxy as Start)({
        allow: ["127.0.0.1"],
        mode: "enforce",
        port: 0,
        log: () => undefined,
        upstream: `http://127.0.0.1:${String(portOf(upstream))}`,
        direct,
      });
      servers.push(server);
      await listening(server);
      return (await tunnel(portOf(server), `127.0.0.1:${String(portOf(echo))}`)).status;
    };
    expect(await status(["127.0.0.1"])).toContain("200");
    expect(await status([])).toContain("502");
  });

  it("forwards plain HTTP only to allowed hosts", async () => {
    const web = createServer((_req, res) => res.end("hello")).listen(0, "127.0.0.1");
    servers.push(web);
    await listening(web);
    const p = await proxy(["127.0.0.1"], "enforce");
    const get = async (host: string) => {
      const { request } = await import("node:http");
      return new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = request(
          { host: "127.0.0.1", port: p.port, path: `http://${host}:${String(portOf(web))}/x` },
          (res) => {
            let body = "";
            res.on("data", (c: Buffer) => (body += c.toString()));
            res.on("end", () => {
              resolve({ status: res.statusCode ?? 0, body });
            });
          },
        );
        req.on("error", reject);
        req.end();
      });
    };
    expect(await get("127.0.0.1")).toEqual({ status: 200, body: "hello" });
    expect((await get("localhost")).status).toBe(403);
  });
});

describe("egress settings", () => {
  it("enforces by default and adds the project's hosts to Ash's", () => {
    expect(parseConfig("").egress).toEqual({ mode: "enforce", allow: [] });
    const list = allowList(["api.anthropic.com"], ["*.internal.example"]);
    expect(list).toContain("registry.npmjs.org");
    expect(list).toContain("api.anthropic.com");
    expect(list).toContain("*.internal.example");
    expect(() => parseConfig("egress: { allow: ['http://x'] }")).toThrow();
  });

  it("points workers at the proxy, except for their services", () => {
    const env = proxyEnv(["postgres"]);
    expect(env.HTTPS_PROXY).toBe("http://ash-egress:3128");
    expect(env.NODE_USE_ENV_PROXY).toBe("1");
    expect(env.no_proxy).toBe("localhost,127.0.0.1,::1,postgres");
  });

  it("chains to this machine's proxy only when a container can reach it", () => {
    expect(upstreamProxy({})).toEqual({});
    expect(upstreamProxy({ HTTPS_PROXY: "http://proxy.corp:8080" })).toEqual({
      url: "http://proxy.corp:8080",
    });
    expect(upstreamProxy({ https_proxy: "http://127.0.0.1:9000" })).toEqual({
      skipped: "http://127.0.0.1:9000",
    });
  });

  it("summarises what the proxy blocked and what it let through unlisted", () => {
    const log = [
      '{"host":"evil.test","port":443,"allowed":false,"listed":false}',
      '{"host":"evil.test","port":443,"allowed":false,"listed":false}',
      '{"host":"pypi.org","port":443,"allowed":true,"listed":true}',
      '{"host":"cdn.test","port":443,"allowed":true,"listed":false}',
      "node: some warning",
    ].join("\n");
    expect(summariseEgress(log)).toEqual({ blocked: ["evil.test"], unlisted: ["cdn.test"] });
  });
});
