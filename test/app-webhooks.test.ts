import { createHmac, createVerify, generateKeyPairSync } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  DeliveryFilter,
  startWebhooks,
  validSignature,
  type Delivery,
} from "../src/daemon/webhooks.js";
import { appJwt, installationTokens, withGitToken } from "../src/github/app.js";
import type { Exec } from "../src/util/exec.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const creds = {
  appId: "12345",
  privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
};

describe("GitHub App sign-in", () => {
  it("signs a JWT GitHub will accept: RS256, issued by the App, nine minutes", () => {
    const jwt = appJwt(creds, 1_000_000);
    const [h, p, sig] = jwt.split(".");
    expect(JSON.parse(Buffer.from(h ?? "", "base64url").toString())).toEqual({
      alg: "RS256",
      typ: "JWT",
    });
    expect(JSON.parse(Buffer.from(p ?? "", "base64url").toString())).toEqual({
      iat: 999_940,
      exp: 1_000_540,
      iss: "12345",
    });
    const v = createVerify("RSA-SHA256");
    v.update(`${h ?? ""}.${p ?? ""}`);
    expect(v.verify(publicKey, Buffer.from(sig ?? "", "base64url"))).toBe(true);
  });

  it("caches the installation token until five minutes before it expires", async () => {
    let clock = Date.parse("2026-12-20T10:00:00Z");
    const calls: string[] = [];
    let n = 0;
    const fakeFetch = (async (url: string, init?: RequestInit) => {
      await Promise.resolve();
      calls.push(`${init?.method ?? "GET"} ${url.replace("https://api.github.com", "")}`);
      const body = url.endsWith("/installation")
        ? { id: 77 }
        : { token: `t${String(++n)}`, expires_at: new Date(clock + 3_600_000).toISOString() };
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;
    const token = installationTokens(
      creds,
      { owner: "o", name: "r" },
      {
        fetch: fakeFetch,
        now: () => clock,
      },
    );
    expect(await token()).toBe("t1");
    clock += 50 * 60_000;
    expect(await token()).toBe("t1");
    clock += 6 * 60_000;
    expect(await token()).toBe("t2");
    expect(calls).toEqual([
      "GET /repos/o/r/installation",
      "POST /app/installations/77/access_tokens",
      "POST /app/installations/77/access_tokens",
    ]);
  });

  it("gives git the token in its environment, never its arguments", async () => {
    const seen: { cmd: string; args: readonly string[]; env?: NodeJS.ProcessEnv }[] = [];
    const base: Exec = async (cmd, args, opts) => {
      await Promise.resolve();
      seen.push({ cmd, args, ...(opts?.env ? { env: opts.env } : {}) });
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    };
    const wrapped = withGitToken(base, () => Promise.resolve("ghs_secret"));
    await wrapped("git", ["push", "origin", "HEAD"], { env: { PATH: "/bin" } });
    await wrapped("docker", ["ps"]);
    expect(seen[0]?.args).toEqual(["push", "origin", "HEAD"]);
    expect(JSON.stringify(seen[0]?.args)).not.toContain("ghs_secret");
    expect(seen[0]?.env).toMatchObject({
      PATH: "/bin",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from("x-access-token:ghs_secret").toString("base64")}`,
    });
    expect(seen[1]?.env).toBeUndefined();
  });
});

describe("webhooks", () => {
  const servers: { close: () => void }[] = [];
  afterEach(() => {
    for (const s of servers.splice(0)) s.close();
  });
  const sign = (body: string) =>
    `sha256=${createHmac("sha256", "s3cret").update(body).digest("hex")}`;

  it("accepts only GitHub's signature for the shared secret", () => {
    const body = Buffer.from('{"a":1}');
    expect(validSignature("s3cret", body, sign('{"a":1}'))).toBe(true);
    expect(validSignature("other", body, sign('{"a":1}'))).toBe(false);
    expect(validSignature("s3cret", body, undefined)).toBe(false);
    expect(validSignature("s3cret", body, "sha256=00")).toBe(false);
  });

  it("wakes the poll for new events on watched repos, not repeats, its own or others", () => {
    const f = new DeliveryFilter(new Set(["o/r"]), "ash-factory[bot]");
    const d = (id: string, more: Partial<Delivery> = {}): Delivery => ({
      id,
      event: "issues",
      repo: "O/R",
      sender: "steview",
      ...more,
    });
    expect(f.verdict(d("1"))).toBe("wake");
    expect(f.verdict(d("1"))).toBe("duplicate");
    expect(f.verdict(d("2", { event: "star" }))).toBe("ignored");
    expect(f.verdict(d("3", { repo: "o/elsewhere" }))).toBe("other-repo");
    expect(f.verdict(d("4", { sender: "ash-factory[bot]" }))).toBe("own");
    expect(f.verdict(d("5", { event: "pull_request_review_comment" }))).toBe("wake");
    // CI on a commit that Ash pushed.
    expect(f.verdict(d("6", { event: "check_suite", sender: "ash-factory[bot]" }))).toBe("wake");
  });

  it("answers deliveries over HTTP and wakes once per real event", async () => {
    const woken: Delivery[] = [];
    const lines: string[] = [];
    const server = startWebhooks({
      port: 0,
      secret: "s3cret",
      filter: new DeliveryFilter(new Set(["o/r"])),
      wake: (d) => woken.push(d),
      log: (l) => lines.push(l),
    });
    servers.push(server);
    await new Promise((r) => server.once("listening", r));
    const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
    const body = JSON.stringify({ repository: { full_name: "o/r" }, sender: { login: "steview" } });
    const post = (signature: string, id: string) =>
      fetch(`${url}/webhook`, {
        method: "POST",
        headers: {
          "x-hub-signature-256": signature,
          "x-github-event": "issues",
          "x-github-delivery": id,
        },
        body,
      });
    expect((await post(sign(body), "a")).status).toBe(202);
    expect((await post(sign(body), "a")).status).toBe(202);
    expect((await post("sha256=bad", "b")).status).toBe(401);
    expect((await fetch(`${url}/healthz`)).status).toBe(200);
    expect(woken.map((d) => [d.id, d.event, d.repo, d.sender])).toEqual([
      ["a", "issues", "o/r", "steview"],
    ]);
    expect(lines).toContain("webhook: refused a delivery with a bad signature");
  });
});
