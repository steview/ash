import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { FilesTracker } from "../src/files/tracker.js";
import type { Forge, Hosts, NewPull } from "../src/hosts/types.js";
import { setUp } from "../src/project/setup.js";
import { runTicket, type RunRecord } from "../src/run/run.js";
import { loadScenario } from "../src/sandbox/scenario.js";
import { exec, run } from "../src/util/exec.js";

const SANDBOX = fileURLToPath(new URL("../sandbox/", import.meta.url));
const ENV = { ...process.env, ASH_COMMIT_NAME: "Ada", ASH_COMMIT_EMAIL: "ada@example.com" };

/** A scenario's project as its people have it before Ash, in a repository of its own. */
async function project(name: string) {
  const files = join(SANDBOX, name, "files");
  const dir = await mkdtemp(join(tmpdir(), `ash-rehearsal-${name}-`));
  const origin = join(dir, "origin.git");
  const work = join(dir, "work");
  const git = (...args: string[]) =>
    run(exec, "git", ["-C", work, "-c", "user.name=Ada", "-c", "user.email=a@x", ...args]);
  await run(exec, "git", ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
  await run(exec, "git", ["clone", "--quiet", origin, work]);
  await git("checkout", "--quiet", "-B", "main");
  const tracked = await run(exec, "git", [
    "-C",
    files,
    ...["ls-files", "--cached", "--others", "--exclude-standard"],
  ]);
  for (const f of tracked.split("\n").filter((p) => !p.startsWith(".ash/")))
    await cp(join(files, f), join(work, f));
  const said: string[] = [];
  await setUp(
    work,
    {},
    {
      exec,
      env: { ...ENV, ASH_HOME: join(dir, "home") },
      say: (line) => said.push(line),
      diagnose: () => Promise.resolve({ findings: [] }),
    },
  );
  return { files, dir, origin, work, git, said: said.join("\n") };
}

describe("ash init on the rehearsal projects, from nothing", () => {
  it.each(["tab", "shelf"])("writes the .ash folder that %s is rehearsed with", async (name) => {
    const { files, dir, work, said } = await project(name);
    for (const f of await readdir(join(work, ".ash")))
      expect(await readFile(join(work, ".ash", f), "utf8"), f).toBe(
        await readFile(join(files, ".ash", f), "utf8"),
      );
    // The one file that people write, which it has to tell them about.
    const own = (await readdir(join(files, ".ash"))).includes("services.yml");
    expect(said.includes("compose.yml, which starts postgres")).toBe(own);
    await rm(dir, { recursive: true });
  });
});

/**
 * Whole runs in real containers, on more than one stack. A script stands in
 * for the coding agent: it applies the patches in the scenario's `stand-in/`,
 * or stops to ask first if there is a question there.
 */
describe.skipIf(!process.env.ASH_TEST_REAL_DOCKER)("rehearsing with real containers", () => {
  const CASES: [name: string, tickets: [key: string, fixRounds: number, asks: boolean][]][] = [
    [
      "tab",
      [
        ["tip", 0, false],
        ["round-up", 1, false],
        ["currency", 0, true],
      ],
    ],
    [
      "shelf",
      [
        ["search", 0, false],
        ["lend", 1, false],
        ["fines", 0, true],
      ],
    ],
  ];

  it.concurrent.each(CASES)(
    "takes three tickets of %s to a pull request",
    async (name, tickets) => {
      const { files, dir, origin, work, git } = await project(name);
      await cp(join(files, ".ash"), join(work, ".ash"), { recursive: true });
      if (!process.env.ASH_TEST_REAL_SCANNERS)
        await writeFile(
          join(work, ".ash", "config.yml"),
          "security: { secrets: false, dependencies: false }\n",
        );
      await git("add", "--all");
      await git("commit", "--quiet", "--message", "Start");
      await git("push", "--quiet", "origin", "main");

      const scenario = await loadScenario(join(SANDBOX, name, "scenario.yml"));
      const tasks = join(dir, name, "backlog", "tasks");
      await mkdir(tasks, { recursive: true });
      const numbers = new Map(scenario.tickets.map((t, i) => [t.key, i + 1]));
      for (const [key, n] of numbers) {
        const t = scenario.tickets[n - 1];
        const head = stringify({ id: `TASK-${String(n)}`, title: t?.title, labels: ["ash:go"] });
        await writeFile(
          join(tasks, `task-${String(n)} - ${key}.md`),
          `---\n${head}---\n\n${t?.body ?? ""}`,
        );
      }

      const opened: NewPull[] = [];
      const forge = {
        kind: "github",
        path: `o/${name}`,
        cloneUrl: origin,
        fileUrl: () => "",
        openPulls: () => Promise.resolve([]),
        createPull: (p: NewPull) => {
          opened.push(p);
          return Promise.resolve({ number: opened.length, html_url: "https://x/pull" });
        },
        labelPull: () => Promise.resolve(),
      } as unknown as Forge;

      const go = async (key: string): Promise<RunRecord> => {
        const number = numbers.get(key) ?? 0;
        const standIn = join(SANDBOX, name, "stand-in", key);
        const base64 = async (file: string): Promise<string> =>
          (await readFile(join(standIn, file)).catch(() => Buffer.from(""))).toString("base64");
        const put = async (file: string): Promise<string> =>
          `echo ${await base64(file)} | base64 -d`;
        const apply = async (n: number): Promise<string> =>
          `${await put(`${String(n)}.patch`)} | git apply && echo Done > /ash/out/summary.md`;
        const question = await base64("stop.md");
        const script = `set -e; cd /workspace; case $ASH_ROLE in
        build) if [ -n "${question}" ] && [ ! -s /ash/in/feedback.md ]; then ${await put("stop.md")} > /ash/out/stop.md
          else ${await apply(1)}; fi ;;
        fix) ${await apply(2)} ;;
        *_review) printf 'VERDICT: approve\\n## Evidence\\n- README.md:1, the tests\\n' > /ash/out/review-$ASH_ROLE.md ;;
        esac`;
        const hosts: Hosts = { tracker: new FilesTracker(join(dir, name)), forge };
        return runTicket(
          hosts,
          exec,
          { owner: "o", repo: name, number },
          {
            home: join(dir, "home"),
            publish: true,
            skipPlan: true,
            env: ENV,
            agentOverride: { provider: "script", script },
          },
        );
      };

      await Promise.all(
        tickets.map(async ([key, fixRounds, asks]) => {
          if (asks) {
            expect(await go(key), key).toMatchObject({
              outcome: "stopped",
              stop: { kind: "Decision" },
            });
            // A person answers at the end of the file, and lets Ash go on.
            const file = join(tasks, `task-${String(numbers.get(key))} - ${key}.md`);
            const answer = await readFile(
              join(SANDBOX, name, "stand-in", key, "answer.md"),
              "utf8",
            );
            const text = (await readFile(file, "utf8")).replace("ash:needs-human", "ash:go");
            await writeFile(file, `${text}\n${answer}`);
          }
          const record = await go(key);
          expect(record, `${key}: ${record.error ?? ""}`).toMatchObject({
            outcome: "pr-opened",
            gate: { baseline: true, check: true },
            fixRounds,
            egress: { blocked: [] },
          });
        }),
      );
      expect(opened).toHaveLength(tickets.length);
      expect(opened.every((p) => !p.draft)).toBe(true);
      await rm(dir, { recursive: true, force: true });
    },
    600_000,
  );
});
