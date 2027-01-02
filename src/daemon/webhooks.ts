import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";

/**
 * Receives GitHub webhooks so `ash serve` reacts in seconds instead of at its
 * next poll. A delivery only wakes the poll: the poll still reads GitHub for
 * the truth, so a lost, repeated or forged event can't make Ash do the
 * wrong thing, only do the right thing sooner.
 */

/** Events that can change what Ash should do. */
export const WAKING_EVENTS: ReadonlySet<string> = new Set([
  "issues",
  "issue_comment",
  "pull_request",
  "pull_request_review",
  "pull_request_review_comment",
  "sub_issues",
  "check_suite",
]);

/** Checks GitHub's `X-Hub-Signature-256` header against the shared secret. */
export function validSignature(secret: string, body: Buffer, header: string | undefined): boolean {
  if (!header?.startsWith("sha256=")) return false;
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(body).digest("hex")}`);
  const given = Buffer.from(header);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export interface Delivery {
  id: string;
  event: string;
  repo: string | undefined;
  /** Who caused it, such as "ash-factory[bot]". */
  sender: string | undefined;
}

/** What to do with a verified delivery. */
export type Verdict = "wake" | "duplicate" | "ignored" | "own" | "other-repo";

/** Decides whether a delivery should wake the poll, remembering recent delivery ids. */
export class DeliveryFilter {
  private readonly seen: string[] = [];

  constructor(
    private readonly repos: ReadonlySet<string>,
    /** The App's own bot login, whose events are Ash's own doing. */
    private readonly self?: string,
    private readonly remember = 1000,
  ) {}

  verdict(d: Delivery): Verdict {
    if (this.seen.includes(d.id)) return "duplicate";
    this.seen.push(d.id);
    if (this.seen.length > this.remember) this.seen.shift();
    if (!WAKING_EVENTS.has(d.event)) return "ignored";
    if (!d.repo || !this.repos.has(d.repo.toLowerCase())) return "other-repo";
    // CI that finished on Ash's own push names Ash as its sender, but is news.
    if (this.self && d.sender === this.self && d.event !== "check_suite") return "own";
    return "wake";
  }
}

/**
 * Starts the webhook listener. `wake` is called for each delivery that
 * matters; `log` for anything worth a line. GET /healthz answers "ok".
 */
export function startWebhooks(opts: {
  port: number;
  secret: string;
  filter: DeliveryFilter;
  wake: (d: Delivery) => void;
  log: (line: string) => void;
}): Server {
  const server = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/healthz") {
      res.writeHead(200).end("ok\n");
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    void readBody(req, 5 * 1024 * 1024).then(
      (body) => {
        if (!validSignature(opts.secret, body, header(req, "x-hub-signature-256"))) {
          opts.log("webhook: refused a delivery with a bad signature");
          res.writeHead(401).end();
          return;
        }
        const delivery = parseDelivery(req, body);
        res.writeHead(202).end();
        const verdict = opts.filter.verdict(delivery);
        if (verdict === "wake") opts.wake(delivery);
      },
      () => {
        res.writeHead(413).end();
      },
    );
  });
  server.listen(opts.port);
  return server;
}

function header(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

function parseDelivery(req: IncomingMessage, body: Buffer): Delivery {
  let payload: { repository?: { full_name?: string }; sender?: { login?: string } } = {};
  try {
    payload = JSON.parse(body.toString("utf8")) as typeof payload;
  } catch {
    // a signed but unreadable body still counts as a delivery, with no repo
  }
  return {
    id: header(req, "x-github-delivery") ?? "",
    event: header(req, "x-github-event") ?? "",
    repo: payload.repository?.full_name,
    sender: payload.sender?.login,
  };
}

function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      resolve(Buffer.concat(chunks));
    });
    req.on("error", reject);
  });
}
