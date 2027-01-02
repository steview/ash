import { request } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  isLoopbackHost,
  parseStatusPort,
  renderStatus,
  startStatusPage,
  type StatusPage,
  type StatusView,
} from "../src/daemon/status-page.js";
import { Store } from "../src/daemon/store.js";

const now = new Date("2026-12-28T12:00:00Z");
const minutesAgo = (n: number): Date => new Date(now.getTime() - n * 60_000);

const view = (more: Partial<StatusView> = {}): StatusView => ({
  now,
  projects: ["o/r"],
  maxRuns: 2,
  daemon: {
    polledAt: minutesAgo(0),
    problems: [],
    pause: undefined,
    stopping: false,
    waiting: [],
    held: [],
    ci: [],
  },
  active: [],
  finished: [],
  limits: [],
  activity: new Map(),
  ...more,
});

/** A store with one run finished, one running and one queued. */
function busyStore(): Store {
  const s = new Store(":memory:");
  const done = s.claim("o/r#1", minutesAgo(90), { title: "Add a basket", url: "https://x/1" }) ?? 0;
  s.startUpTo(1, minutesAgo(80));
  s.finish(done, minutesAgo(65), { outcome: "pr-opened", pullRequest: "https://x/pull/9" });
  s.claim("o/r#2", minutesAgo(20), { title: "Show prices", url: "https://x/2" });
  s.startUpTo(1, minutesAgo(12));
  s.claim("o/r#3", minutesAgo(5), { title: "Sort by name", url: "https://x/3" });
  return s;
}

describe("status page", () => {
  it("shows what is running, queued, finished and spent", () => {
    const s = busyStore();
    const html = renderStatus(
      view({
        active: s.active(),
        finished: s.finished(20),
        limits: [
          {
            name: "seven_day",
            used: 0.43,
            exhausted: false,
            resetsAt: "2027-01-04T11:00:00Z",
            readAt: minutesAgo(3).toISOString(),
          },
        ],
        activity: new Map([["o/r#2", "Building"]]),
      }),
    );
    expect(html).toContain("<title>1 running, 0 waiting for you - Ash</title>");
    expect(html).toContain('<a href="https://x/2">Show prices</a>');
    expect(html).toContain("Building");
    expect(html).toContain("12m 00s so far");
    expect(html).toContain("Queued: starts when there is room");
    expect(html).toContain('<a href="https://x/pull/9">Opened a pull request</a>');
    expect(html).toContain("1 hour ago, took 15m 00s");
    expect(html).toContain("Weekly limit");
    expect(html).toContain("43% spent");
  });

  it("shows what waits for a person, a pause and a failed poll", () => {
    const base = view();
    const html = renderStatus({
      ...base,
      daemon: {
        ...base.daemon,
        waiting: [{ key: "o/r#4", title: "Pick a colour", url: "https://x/4", why: "Ash stopped" }],
        held: [{ key: "o/r#5", title: "Later", url: "https://x/5", why: "blocked by #4" }],
        pause: { until: new Date("2026-12-28T15:00:00Z"), why: "the limit is used up" },
        problems: ["o/r: poll failed: down"],
      },
    });
    expect(html).toContain("0 running, 1 waiting for you");
    expect(html).toContain("Pick a colour");
    expect(html).toContain("Not starting: blocked by #4");
    expect(html).toContain("New tickets are paused until");
    expect(html).toContain("poll failed: down");
  });

  it("never lets a ticket's text become markup, or link anywhere but the web", () => {
    const s = new Store(":memory:");
    s.claim("o/r#1", now, { title: '<img src=x onerror="a()">', url: "javascript:alert(1)" });
    s.startUpTo(1, now);
    const html = renderStatus(
      view({ active: s.active(), activity: new Map([["o/r#1", "<script>x</script>"]]) }),
    );
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("javascript:");
    expect(html).toContain("&lt;img src=x onerror=&quot;a()&quot;&gt;");
  });

  it("shows runs from before Ash kept titles by their ticket", () => {
    const dir = mkdtempSync(join(tmpdir(), "ash-store-"));
    const path = join(dir, "ash.db");
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE runs (id INTEGER PRIMARY KEY, ticket TEXT NOT NULL, state TEXT NOT NULL,
      queued_at TEXT NOT NULL, started_at TEXT, ended_at TEXT, phase TEXT, outcome TEXT,
      pull_request TEXT, error TEXT, folder TEXT);
      INSERT INTO runs (ticket, state, queued_at, ended_at, outcome)
        VALUES ('o/r#7', 'done', '2026-12-20T10:00:00Z', '2026-12-20T10:05:00Z', 'plan-posted');`);
    old.close();
    const s = new Store(path);
    const html = renderStatus(view({ finished: s.finished(20) }));
    s.close();
    rmSync(dir, { recursive: true });
    expect(html).toContain("o/r#7");
    expect(html).toContain("Posted a plan");
  });
});

describe("serving the status page", () => {
  const pages: StatusPage[] = [];
  afterEach(() => {
    for (const p of pages.splice(0)) p.close();
  });
  const start = async (port = 0, read: () => StatusView = () => view()) => {
    const lines: string[] = [];
    const page = await startStatusPage({ port, read, log: (l) => lines.push(l) });
    if (page) pages.push(page);
    return { page, lines };
  };
  /** fetch won't set a Host header, so ask by hand. */
  const ask = (url: string, host: string, method = "GET", path = "/") =>
    new Promise<{ status: number | undefined; body: string; csp: string }>((resolve, reject) => {
      request(url + path, { method, headers: { host } }, (res) => {
        let body = "";
        res.on("data", (c: Buffer) => (body += c.toString()));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            body,
            csp: String(res.headers["content-security-policy"]),
          });
        });
      })
        .on("error", reject)
        .end();
    });

  it("answers this machine only, whatever name a website points at it", async () => {
    const { page } = await start();
    const url = page?.url ?? "";
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const ok = await ask(url, "localhost:9000");
    expect(ok.status).toBe(200);
    expect(ok.csp).toContain("default-src 'none'");
    const rebound = await ask(url, "evil.example:4274");
    expect(rebound.status).toBe(403);
    expect(rebound.body).not.toContain("o/r");
    expect(isLoopbackHost("[::1]:4274")).toBe(true);
    expect(isLoopbackHost("localhost.evil.example")).toBe(false);
    expect(isLoopbackHost(undefined)).toBe(false);
  });

  it("only reads", async () => {
    const { page } = await start();
    const url = page?.url ?? "";
    expect((await ask(url, "localhost", "POST")).status).toBe(405);
    expect((await ask(url, "localhost", "GET", "/other")).status).toBe(404);
  });

  it("carries on without the page when the port is taken", async () => {
    const { page } = await start();
    const second = await start(Number(new URL(page?.url ?? "").port));
    expect(second.page).toBeUndefined();
    expect(second.lines[0]).toContain("No status page");
  });

  it("logs a failure to read, and doesn't put it on the page", async () => {
    const { page, lines } = await start(0, () => {
      throw new Error("database is locked");
    });
    const res = await ask(page?.url ?? "", "localhost");
    expect(res.status).toBe(500);
    expect(res.body).not.toContain("locked");
    expect(lines).toContain("status page: database is locked");
  });

  it("reads --status-port", () => {
    expect(parseStatusPort("4274")).toBe(4274);
    expect(parseStatusPort("off")).toBeUndefined();
    expect(() => parseStatusPort("0")).toThrow("--status-port");
    expect(() => parseStatusPort("x")).toThrow("--status-port");
  });
});
