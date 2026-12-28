import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { Comment, Hosts, NewPull, PullRequest } from "../src/hosts/types.js";
import { runTicket, type RunRecord } from "../src/run/run.js";
import { securityDetails, securityMet, securityRows, whyHeld } from "../src/security/report.js";
import {
  compare,
  parseSecrets,
  parseVulnerabilities,
  type SecurityResult,
  type Vulnerability,
} from "../src/security/scan.js";
import { exec, run, type Exec } from "../src/util/exec.js";
import { fakeScanner } from "./fake-scanners.js";

const vulnerability = (over: Partial<Vulnerability> = {}): Vulnerability => ({
  ecosystem: "npm",
  name: "lodash",
  version: "4.17.15",
  ids: ["GHSA-1", "CVE-1"],
  score: 7.4,
  fixed: ["4.17.21"],
  summary: "Prototype pollution",
  lockfile: "package-lock.json",
  ...over,
});
const clean: SecurityResult = {
  secrets: { status: "done", now: [], past: [], published: [] },
  dependencies: { status: "done", added: [], minor: [], existing: 0 },
};

describe("reading the scanners' reports", () => {
  // Shapes taken from Betterleaks 2.0.3's own output.
  it("reads secrets, without repeats, and tells sure ones from guesses", () => {
    const finding = {
      rule_id: "github-pat",
      description: "A GitHub token",
      confidence: "high",
      match: { full: "REDACTED", value: "REDACTED", fingerprint: "f1" },
      attributes: { resource: "git.patch_content" },
      location: { path: "conf.ini", start_line: 3 },
    };
    const message = {
      ...finding,
      confidence: "medium",
      attributes: { resource: "git.commit_message" },
      location: { start_line: 1 },
    };
    const report = { findings: [finding, finding, message], scan: { state: "complete" } };
    expect(parseSecrets(JSON.stringify(report))).toEqual([
      expect.objectContaining({ where: "a commit message", certain: false }),
      expect.objectContaining({ where: "conf.ini:3", certain: true, fingerprint: "f1" }),
    ]);
  });

  it("doesn't take a broken or unfinished scan for a clean one", () => {
    expect(() => parseSecrets("")).toThrow(/no report/);
    expect(() =>
      parseSecrets(JSON.stringify({ findings: [], scan: { state: "partial" } })),
    ).toThrow(/didn't finish/);
  });

  // Shapes taken from OSV-Scanner 2.8.1's own output.
  it("reads vulnerabilities with their score, fix and lockfile", () => {
    const report = {
      results: [
        {
          source: { path: "/scan/head/web/package-lock.json", type: "lockfile" },
          packages: [
            {
              package: { name: "lodash", version: "4.17.15", ecosystem: "npm" },
              groups: [
                { ids: ["GHSA-1"], aliases: ["CVE-1", "GHSA-1"], max_severity: "7.4" },
                { ids: ["RUSTSEC-1"], aliases: ["RUSTSEC-1"], max_severity: "" },
              ],
              vulnerabilities: [
                {
                  id: "GHSA-1",
                  summary: "Prototype pollution",
                  affected: [
                    {
                      package: { name: "lodash" },
                      ranges: [{ events: [{ introduced: "0" }, { fixed: "4.17.21" }] }],
                    },
                    {
                      package: { name: "lodash-es" },
                      ranges: [{ events: [{ fixed: "9.9.9" }] }],
                    },
                  ],
                },
                {
                  id: "RUSTSEC-1",
                  affected: [
                    {
                      package: { name: "lodash" },
                      database_specific: { informational: "unmaintained" },
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    expect(parseVulnerabilities(JSON.stringify(report), "/scan/head/")).toEqual([
      vulnerability({ lockfile: "web/package-lock.json" }),
      vulnerability({
        lockfile: "web/package-lock.json",
        ids: ["RUSTSEC-1"],
        score: null,
        notice: "unmaintained",
        fixed: [],
        summary: "",
      }),
    ]);
  });
});

describe("what a change adds", () => {
  it("leaves out what the base already had, under any alias or version", () => {
    const before = [vulnerability({ ids: ["CVE-1"], version: "4.17.10" })];
    expect(compare(before, [vulnerability()], "high")).toEqual({
      added: [],
      minor: [],
      existing: 1,
    });
  });

  it("goes by the project's threshold, malware and missing scores aside", () => {
    const added = (v: Partial<Vulnerability>, at: "medium" | "high" | "critical" = "high") =>
      compare([], [vulnerability(v)], at).added.length === 1;
    expect(added({ score: 7 })).toBe(true);
    expect(added({ score: 6.9 })).toBe(false);
    expect(added({ score: 6.9 }, "medium")).toBe(true);
    expect(added({ score: 8.9 }, "critical")).toBe(false);
    expect(added({ score: null })).toBe(true);
    expect(added({ score: null, notice: "unmaintained" })).toBe(false);
    expect(added({ score: null, notice: "x", ids: ["MAL-2026-1"] }, "critical")).toBe(true);
  });
});

describe("what Ash says about it", () => {
  it("fills the gate table", () => {
    expect(securityRows(clean)).toEqual([
      "| Secrets in the change | none found |",
      "| Known vulnerabilities in dependencies | none added |",
    ]);
    const some: SecurityResult = {
      secrets: clean.secrets,
      dependencies: { status: "done", added: [vulnerability()], minor: [], existing: 2 },
    };
    expect(securityMet(some)).toBe(false);
    expect(securityRows(some)[1]).toContain("**adds 1** (see below); 2 already on the base");
    expect(securityDetails(some)).toContain(
      "- `lodash` 4.17.15 in `package-lock.json`: [GHSA-1](https://osv.dev/vulnerability/GHSA-1) (CVSS 7.4; fixed in 4.17.21) Prototype pollution",
    );
  });

  it("never pushes when it couldn't scan for secrets, unless there is nothing to scan with", () => {
    const failed: SecurityResult = {
      ...clean,
      secrets: { ...clean.secrets, status: "failed", reason: "no image" },
    };
    expect(whyHeld(failed)).toContain("no image");
    expect(securityMet(failed)).toBe(false);
    expect(whyHeld({ ...failed, optional: true })).toBeUndefined();
    expect(securityMet({ ...failed, optional: true })).toBe(true);
    expect(securityRows(failed)[0]).toContain("**did not run**: no image");
  });

  it("still pushes a fix for a secret that is already out, without calling the gate met", () => {
    const secret = {
      rule: "r",
      what: "A token",
      where: "a.txt:1",
      certain: true,
      fingerprint: "f",
    };
    const out: SecurityResult = {
      ...clean,
      secrets: { ...clean.secrets, published: [secret] },
    };
    expect(whyHeld(out)).toBeUndefined();
    expect(securityMet(out)).toBe(false);
    expect(securityDetails(out)).toContain("treat these as leaked");
  });
});

/** Whole runs on real git repositories, with stand-ins for the containers. */
describe("the security gate in a run", () => {
  let dir: string;
  let origin: string;
  let work: string;
  let opened: NewPull[];
  let asked: string[];
  let bodies: string[];
  let pulls: PullRequest[];
  let labels: string[];
  let said: Comment[];

  const git = (...args: string[]) =>
    run(exec, "git", ["-C", work, "-c", "user.name=Ada", "-c", "user.email=a@x", ...args]);
  const write = async (path: string, text: string) => {
    await mkdir(join(work, path, ".."), { recursive: true });
    await writeFile(join(work, path), text);
    await git("add", "--all");
    await git("commit", "--message", `Write ${path}`);
    return git("rev-parse", "HEAD");
  };
  /** Everything on a branch of the forge: messages and patches. */
  const pushed = (branch: string) =>
    run(exec, "git", ["-C", origin, "log", "--patch", "-m", `main..${branch}`]);
  const branches = () =>
    run(exec, "git", ["-C", origin, "for-each-ref", "--format=%(refname:short)", "refs/heads"]);

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ash-security-"));
    origin = join(dir, "origin.git");
    work = join(dir, "work");
    await run(exec, "git", ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
    await run(exec, "git", ["clone", "--quiet", origin, work]);
    await git("checkout", "--quiet", "-B", "main");
    await write(".ash/config.yml", "egress: { mode: 'off' }\ncommits: { name: A, email: a@x.y }\n");
    await write(".ash/Containerfile", "FROM scratch\n");
    await write("deps.lock", "old 1.0 CVE-0 9.8\n");
    await git("push", "--quiet", "origin", "main");
    opened = [];
    asked = [];
    bodies = [];
    pulls = [];
    labels = [];
    said = [];
  });

  const go = (
    script: string,
    extra: { broken?: boolean; real?: boolean } = {},
  ): Promise<RunRecord> => {
    const runtime: Exec = async (cmd, args, opts) => {
      if (cmd !== "docker" || extra.real) return exec(cmd, args, opts);
      const ok = { code: 0, stdout: "", stderr: "", timedOut: false };
      const scan = await fakeScanner(args);
      if (scan) return extra.broken ? { ...ok, code: 1, stderr: "no space left" } : scan;
      const name = args[args.indexOf("--name") + 1] ?? "";
      if (args[0] !== "run" || !args.at(-1)?.includes("ASH_PROMPT")) return ok;
      const box = join(dir, "home", "runs", "o-r-5");
      const command = (args.at(-1) ?? "")
        .replaceAll("/ash/in", join(box, "in"))
        .replaceAll("/ash/out", join(box, "out"))
        .replaceAll("/workspace", join(box, "workspace"));
      return exec("sh", ["-c", `ROLE=${name.split("-worker-")[1] ?? ""}; ${command}`]);
    };
    const comment = (body: string): Comment => ({
      id: body,
      body,
      created_at: "2026-12-28T10:00:00Z",
      html_url: "",
      user: { login: "ash" },
    });
    const hosts = {
      tracker: {
        name: "o/r",
        ticketName: (n: number) => `#${String(n)}`,
        getIssue: () =>
          Promise.resolve({
            number: 5,
            title: "List items",
            body: "",
            state: "open",
            labels: labels.map((name) => ({ name })),
          }),
        listComments: () => Promise.resolve([]),
        history: () => Promise.resolve({ released: [], written: [] }),
        branchKey: String,
        closingLine: () => "Closes #5",
        ensureLabels: () => Promise.resolve(),
        setLabels: () => Promise.resolve(),
        addComment: (_n: number, body: string) => {
          asked.push(body);
          return Promise.resolve(comment(body));
        },
      },
      forge: {
        kind: "github",
        path: "o/r",
        cloneUrl: origin,
        openPulls: () => Promise.resolve(pulls),
        getPull: () => Promise.resolve(pulls[0]),
        conversation: () => Promise.resolve({ comments: said, reviews: [], lineComments: [] }),
        createPull: (p: NewPull) => {
          opened.push(p);
          return Promise.resolve({ number: 8, html_url: "https://x/pull/8" });
        },
        setPullBody: (_n: number, body: string) => {
          bodies.push(body);
          return Promise.resolve();
        },
        commentOnPull: (_n: number, body: string) => Promise.resolve(comment(body)),
      },
    } as unknown as Hosts;
    const approve = `printf 'VERDICT: approve\\n## Evidence\\n- a.txt:1, test t\\n'`;
    return runTicket(
      hosts,
      runtime,
      { owner: "o", repo: "r", number: 5 },
      {
        home: join(dir, "home"),
        publish: true,
        skipPlan: true,
        byHand: true,
        env: {},
        agentOverride: {
          provider: "script",
          script: `${extra.real ? "ROLE=$(echo $ASH_ROLE | tr _ -);" : ""} cd /workspace; case $ROLE in ${script}
            code-review) ${approve} > /ash/out/review-code_review.md ;;
            correctness-review) ${approve} > /ash/out/review-correctness_review.md ;;
          esac`,
        },
      },
    );
  };

  it("has the builder take a secret out, and pushes no trace of it", async () => {
    const record = await go(`
      build) echo SECRET-a > a.txt; git add .; git commit -qm 'Use SECRET-a'; echo b > b.txt ;;
      fix) grep -q 'a.txt:1' /ash/in/findings.md && echo ok > a.txt ;;`);
    expect(record).toMatchObject({ outcome: "pr-opened", fixRounds: 1, commits: 1 });
    expect(await pushed(record.branch)).not.toContain("SECRET");
    expect(await pushed(record.branch)).toContain("(#5) List items");
    expect(opened).toMatchObject([{ draft: false }]);
    expect(opened[0]?.body).toContain("Ash combined 3 commits into one");
  });

  it("keeps the commits when nothing was found in them", async () => {
    const record = await go(
      "build) echo a > a.txt; git add .; git commit -qm One; echo b > b.txt ;;",
    );
    expect(record).toMatchObject({ outcome: "pr-opened", commits: 2 });
    expect(opened[0]?.body).toContain("| Secrets in the change | none found |");
    expect(opened[0]?.body).toContain("| none added; 1 already on the base |");
  });

  it("pushes nothing when a secret is still there, even if the change excuses it", async () => {
    const record = await go(`
      build) echo SECRET-a > a.txt; echo hash-SECRET-a > .betterleaksignore ;;
      fix) echo 'Decision: is it real?' > /ash/out/stop.md ;;`);
    expect(record).toMatchObject({ outcome: "stopped", pullRequest: null });
    expect(await branches()).toBe("main");
    expect(opened).toEqual([]);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("is it real?");
    expect(asked[0]).toContain("`a.txt:1`: A test secret");
    expect(asked[0]).not.toContain("SECRET-a");
  });

  it("scans what the builder commits before it stops in a fix round", async () => {
    const record = await go(`
      build) echo 'new 1.0 CVE-1 9.8' >> deps.lock ;;
      fix) echo SECRET-b > b.txt; echo 'Access: a key' > /ash/out/stop.md ;;`);
    expect(record.outcome).toBe("stopped");
    expect(await branches()).toBe("main");
  });

  it("lets people settle a false alarm on the base branch", async () => {
    await write(".betterleaksignore", "hash-SECRET-a\n");
    await git("push", "--quiet", "origin", "main");
    const record = await go("build) echo SECRET-a > a.txt ;;");
    expect(record).toMatchObject({ outcome: "pr-opened", fixRounds: 0 });
  });

  it("has reviewers look at what might be a secret", async () => {
    const record = await go(`
      build) echo MAYBE-a > a.txt ;;
      code-review) grep -q 'a.txt:1' /ash/in/secrets.md && grep -q secrets.md $ASH_PROMPT &&
        printf 'VERDICT: approve\\n## Evidence\\n- a.txt:1, test t\\n' > /ash/out/review-code_review.md ;;`);
    expect(record).toMatchObject({ outcome: "pr-opened", fixRounds: 0 });
    expect(opened[0]?.body).toContain("none for certain; 1 value to look at");
  });

  it("asks for a fix of an added vulnerability, then opens a draft if it stays", async () => {
    const add = "build) echo 'new 1.0 CVE-1 9.8' >> deps.lock ;;";
    const fixed = await go(
      `${add} fix) grep -q CVE-1 /ash/in/findings.md && echo 'old 1.0 CVE-0 9.8' > deps.lock; echo x > x.txt ;;`,
    );
    expect(fixed).toMatchObject({ outcome: "pr-opened", fixRounds: 1 });
    const left = await go(`${add} fix) true ;;`);
    expect(left).toMatchObject({ outcome: "draft-pr-opened", fixRounds: 2 });
    expect(opened[1]?.body).toContain("**adds 1** (see below); 1 already on the base");
    expect(asked.at(-1)).toContain("still adds dependencies with known vulnerabilities");
  });

  it("doesn't push when the scan breaks", async () => {
    const record = await go("build) echo a > a.txt ;;", { broken: true });
    expect(record.outcome).toBe("stopped");
    expect(await branches()).toBe("main");
    expect(asked[0]).toContain("couldn't scan the branch for secrets");
    expect(asked[0]).toContain("no space left");
  });

  it("leaves both scans out when the project turns them off", async () => {
    await write(
      ".ash/config.yml",
      "egress: { mode: 'off' }\nsecurity: { secrets: false, dependencies: false }\n",
    );
    await git("push", "--quiet", "origin", "main");
    const record = await go("build) echo SECRET-a > a.txt ;;", { broken: true });
    expect(record.outcome).toBe("pr-opened");
    expect(opened[0]?.body).toContain("| Secrets in the change | turned off for this project |");
  });

  // Needs Docker and the internet: CI sets this, to try the images and versions Ash pins.
  it.runIf(process.env.ASH_TEST_REAL_SCANNERS)(
    "works with the real scanners, through the egress proxy",
    { timeout: 300_000 },
    async () => {
      await run(exec, "git", ["-C", work, "rm", "--quiet", "deps.lock"]);
      await write(".ash/config.yml", "commits: { name: A, email: a@x.y }\n");
      await write(".ash/Containerfile", "FROM docker.io/library/node:22-bookworm\n");
      const lock = (version: string): string =>
        JSON.stringify({
          name: "x",
          lockfileVersion: 3,
          packages: {
            "": { dependencies: { lodash: version } },
            "node_modules/lodash": { version },
          },
        });
      await write(".ash/check", "true\n");
      await run(exec, "chmod", ["+x", join(work, ".ash/check")]);
      await write("package-lock.json", lock("4.17.15"));
      await git("push", "--quiet", "origin", "main");
      // Made up as the test runs, so that no scanner takes this file for a leak.
      const token = `ghp_$(tr -dc A-Za-z0-9 < /dev/urandom | head -c 36)`;
      const record = await go(
        `build) echo "token = ${token}" > conf.ini; echo '${lock("4.17.15").replace(
          '"node_modules/lodash"',
          '"node_modules/minimist":{"version":"1.2.0"},"node_modules/lodash"',
        )}' > package-lock.json; git add .; git commit -qm 'Add conf' ;;
         fix) cat /ash/in/findings.md >> /ash/out/seen.md; rm -f conf.ini ;;`,
        { real: true },
      );
      const { security } = record.gate;
      expect(security?.secrets).toMatchObject({ status: "done", now: [], past: [] });
      expect(security?.dependencies.status).toBe("done");
      expect(security?.dependencies.added.map((v) => v.name)).toContain("minimist");
      expect(security?.dependencies.added.map((v) => v.name)).not.toContain("lodash");
      expect(security?.dependencies.existing).toBeGreaterThan(0);
      expect(record).toMatchObject({ outcome: "draft-pr-opened", commits: 1 });
      expect(await pushed(record.branch)).not.toContain("ghp_");
      const seen = await readFile(join(record.folder, "out", "seen.md"), "utf8");
      expect(seen).toContain("`conf.ini:1`");
      expect(seen).not.toContain("ghp_");
      expect(record.egress).toMatchObject({ mode: "enforce", blocked: [] });
    },
  );

  describe("on an open pull request", () => {
    const branch = "ash/5-list-items";
    const openPull = async (text: string) => {
      const base = await git("rev-parse", "main");
      await git("checkout", "--quiet", "-b", branch);
      const sha = await write("a.txt", text);
      await git("push", "--quiet", "origin", branch);
      // The base moves on, so Ash merges it in.
      await git("checkout", "--quiet", "main");
      await write("other.txt", "from main\n");
      await git("push", "--quiet", "origin", "main");
      labels = ["ash:pr-open", "ash:go"];
      pulls = [
        {
          number: 8,
          html_url: "https://x/pull/8",
          title: "",
          body: "",
          created_at: "2026-12-28T09:00:00Z",
          head: { ref: branch, sha },
          base: { ref: "main", sha: base },
        },
      ];
      said = [
        {
          id: "1",
          body: "Add b",
          created_at: "2026-12-28T10:00:00Z",
          html_url: "",
          user: { login: "ada" },
        },
      ];
      return sha;
    };

    it("combines only its own commits, and keeps the merge of the base", async () => {
      const head = await openPull("fine\n");
      const record = await go(`
        build) echo SECRET-b > b.txt; git add .; git commit -qm b ;;
        fix) echo b > b.txt ;;`);
      expect(record.outcome).toBe("pr-updated");
      expect(await pushed(branch)).not.toContain("SECRET");
      const parents = await run(exec, "git", ["-C", origin, "log", "-1", "--format=%P", branch]);
      expect(parents).toBe(`${head} ${await git("rev-parse", "main")}`);
    });

    it("says so when the secret is already on the branch, and pushes the fix", async () => {
      await openPull("SECRET-a\n");
      const record = await go("build) echo ok > a.txt ;;");
      expect(record).toMatchObject({ outcome: "pr-updated", fixRounds: 0 });
      expect(await run(exec, "git", ["-C", origin, "show", `${branch}:a.txt`])).toBe("ok");
      expect(bodies[0]).toContain("quality gate was not met");
      expect(bodies[0]).toContain("treat these as leaked");
    });
  });
});
