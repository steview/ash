import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Store } from "../src/daemon/store.js";
import { exec, run } from "../src/util/exec.js";
import type { World } from "./serve-and-die.js";

const PROGRAM = fileURLToPath(new URL("serve-and-die.ts", import.meta.url));

/** Starts Ash as a process of its own, and waits for its end. Returns what ended it, if it was killed. */
const serve = (dir: string, ...kill: string[]): Promise<string | null> =>
  new Promise((resolve, reject) => {
    const args = ["--no-warnings", "--import", "tsx", PROGRAM, dir, ...kill];
    const child = spawn(process.execPath, args, { stdio: ["ignore", "ignore", "pipe"] });
    let said = "";
    child.stderr.on("data", (d: Buffer) => (said += d.toString()));
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (code) reject(new Error(said));
      else resolve(signal);
    });
  });

const read = async (dir: string, file: string): Promise<string[]> =>
  (await readFile(join(dir, file), "utf8").catch(() => "")).split("\n").filter(Boolean);
const worldOf = async (dir: string): Promise<World> =>
  JSON.parse(await readFile(join(dir, "world.json"), "utf8")) as World;

const BRANCH = "ash/5-add-a";

/** All that people can see, without what differs from run to run. */
async function visible(dir: string): Promise<unknown> {
  const git = (...args: string[]) => run(exec, "git", ["-C", join(dir, "origin.git"), ...args]);
  const same = (text: string | null): string =>
    (text ?? "").replace(/\b[0-9a-f]{7,40}\b/g, "<commit>").replace(/\b\d+m? ?\d*s\b/g, "<time>");
  const world = await worldOf(dir);
  const pushed = (await git("for-each-ref", "--format=%(refname)")).includes(BRANCH);
  return {
    labels: world.labels.sort(),
    comments: world.comments.map((c) => same(c.body)),
    pulls: world.pulls.map((p) => [p.title, p.head.ref, p.draft, same(p.body)]),
    onPull: world.onPull.map((c) => same(c.body)),
    files: pushed ? await git("show", `${BRANCH}:a.txt`) : "",
    commits: pushed ? await git("log", "--format=%s", BRANCH) : "",
  };
}

/** How each phase begins, by what a person did last. */
type Phase = "plan" | "build" | "respond";

const ROLES = ["baseline", "plan", "build", "check", "fix", "code_review", "correctness_review"];
const isWork = (event: string): boolean => ROLES.includes(event.replace(/ \d+$/, ""));

/** Where Ash is killed, in the middle of each phase. Every event in the program can be one. */
const CASES: [Phase, event: string, "before" | "after"][] = [
  ["plan", "git clone 1", "after"],
  ["plan", "plan 1", "after"],
  ["plan", "addComment 1", "before"],
  ["plan", "addComment 1", "after"],
  ["build", "baseline 1", "after"],
  ["build", "build 1", "after"],
  ["build", "check 1", "before"],
  ["build", "code_review 1", "after"],
  ["build", "fix 1", "after"],
  ["build", "git push 1", "after"],
  ["build", "createPull 1", "before"],
  ["build", "createPull 1", "after"],
  ["build", "setLabels 2", "after"],
  ["respond", "build 1", "after"],
  ["respond", "git push 1", "after"],
  ["respond", "setPullBody 1", "after"],
  ["respond", "commentOnPull 1", "after"],
];

describe("killing Ash and starting it again", { timeout: 60_000 }, () => {
  let root: string;
  /** What each phase leaves when nothing goes wrong, and everything it does. */
  const whole = new Map<Phase, { seen: unknown; events: string[] }>();
  const folder = (phase: Phase): string => join(root, phase);

  /** Ash's own folder isn't copied: a phase can start without it. */
  const copy = async (from: string, to: string): Promise<void> => {
    await mkdir(to);
    for (const f of ["origin.git", "world.json"])
      await cp(join(from, f), join(to, f), { recursive: true });
  };
  const person = async (dir: string, comment?: "onPull"): Promise<void> => {
    const world = await worldOf(dir);
    world.labels = world.labels.filter((l) => l !== "ash:plan-review").concat("ash:go");
    world.released.push(new Date().toISOString());
    const created_at = new Date().toISOString();
    if (comment)
      world[comment].push({
        id: 99,
        body: "Bigger",
        created_at,
        html_url: "https://x/99",
        user: { login: "ada" },
      });
    await writeFile(join(dir, "world.json"), JSON.stringify(world));
  };

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "ash-crash-"));
    const first = folder("plan");
    const origin = join(first, "origin.git");
    const work = join(root, "work");
    const git = (...args: string[]) =>
      run(exec, "git", ["-C", work, "-c", "user.name=Ada", "-c", "user.email=a@x", ...args]);
    await mkdir(first);
    await run(exec, "git", ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
    await run(exec, "git", ["clone", "--quiet", origin, work]);
    await git("checkout", "--quiet", "-B", "main");
    await mkdir(join(work, ".ash"));
    await writeFile(
      join(work, ".ash", "config.yml"),
      "egress: { mode: 'off' }\nsecurity: { secrets: false, dependencies: false }\ncommits: { name: A, email: a@x.y }\n",
    );
    await writeFile(join(work, ".ash", "Containerfile"), "FROM scratch\n");
    await writeFile(join(work, ".ash", "check"), "#!/bin/sh\necho checked\n", { mode: 0o755 });
    await git("add", "--all");
    await git("commit", "--quiet", "--message", "Start");
    await git("push", "--quiet", "origin", "main");
    const world: World = { labels: [], released: [], comments: [], pulls: [], onPull: [] };
    await writeFile(join(first, "world.json"), JSON.stringify(world));

    let before: string | undefined;
    for (const phase of ["plan", "build", "respond"] as const) {
      const dir = folder(phase);
      if (before) await copy(before, dir);
      await person(dir, phase === "respond" ? "onPull" : undefined);
      before = `${dir}-done`;
      await copy(dir, before);
      expect(await serve(before)).toBeNull();
      whole.set(phase, { seen: await visible(before), events: await read(before, "events") });
    }
  }, 60_000);
  afterAll(() => rm(root, { recursive: true, force: true }));

  it("goes through every phase when nothing goes wrong", async () => {
    const world = await worldOf(`${folder("respond")}-done`);
    expect(world.labels).toEqual(["ash:pr-open"]);
    expect(world.comments).toHaveLength(1);
    expect(world.pulls).toHaveLength(1);
    expect(world.onPull).toHaveLength(2);
    expect(whole.get("build")?.events).toContain("fix 1");
  });

  const cases = process.env.ASH_TEST_EVERY_CRASH ? [] : CASES;
  it.concurrent.each(cases)("in the %s phase, at %s, %s it", async (...args) => {
    await survives(...args);
  });

  /** Kills Ash there, and starts it again: in the end, people see what they would have seen anyway. */
  const survives = async (phase: Phase, event: string, when: string): Promise<void> => {
    const dir = join(root, `${phase}-${event}-${when}`.replaceAll(" ", "-"));
    await copy(folder(phase), dir);
    expect(await serve(dir, event, when)).toBe("SIGKILL");
    const begun = await read(dir, "events");
    expect(await serve(dir)).toBeNull();
    const { seen, events } = whole.get(phase) ?? { seen: undefined, events: [] };
    expect(await visible(dir)).toEqual(seen);

    // At most the step that Ash was killed in is done twice, and none that was finished.
    const did = (await read(dir, "events")).filter(isWork);
    const extra = did.length - events.filter(isWork).length;
    expect(extra).toBeLessThanOrEqual(1);
    expect(begun.length).toBeLessThan((await read(dir, "events")).length);

    const store = new Store(join(dir, "home", "ash.db"));
    expect(store.ledger()[0]?.outcome).toBe("cut-off");
    expect(store.ledger()).toHaveLength(2);
    store.close();
    // The builder's own memory of a turn that was cut off can't be trusted.
    const anew = await read(dir, "new-sessions");
    const fixes = (list: string[]): number => list.filter((e) => e.startsWith("fix ")).length;
    const again = fixes(did) > fixes(events) || (event === "fix 1" && when === "before");
    expect(anew).toEqual(again ? ["fix"] : []);
    await rm(dir, { recursive: true, force: true });
  };

  // Takes minutes: for when the workflow changes.
  it.skipIf(!process.env.ASH_TEST_EVERY_CRASH)(
    "before and after everything it does",
    { timeout: 1_800_000 },
    async () => {
      const all = [...whole].flatMap(([phase, { events }]) =>
        events.flatMap((e) => (["before", "after"] as const).map((w) => [phase, e, w] as const)),
      );
      const failed: string[] = [];
      const next = async (): Promise<void> => {
        for (let c = all.shift(); c; c = all.shift()) {
          const name = c.join(", ");
          await survives(...c).catch((err: unknown) => {
            failed.push(`${name}: ${String(err)}`);
          });
        }
      };
      await Promise.all(Array.from({ length: 4 }, next));
      expect(failed).toEqual([]);
    },
  );

  it("stops and asks a person when it is killed each time", async () => {
    const dir = join(root, "again-and-again");
    await copy(folder("build"), dir);
    for (let n = 0; n < 3; n += 1)
      expect(await serve(dir, "code_review 1", "after")).toBe("SIGKILL");
    expect(await serve(dir)).toBeNull();
    const world = await worldOf(dir);
    expect(world.labels).toEqual(["ash:needs-human"]);
    expect(world.comments).toHaveLength(2);
    expect(world.comments[1]?.body).toContain("cut off 3 times in a row");
    expect(world.pulls).toEqual([]);
    expect(await serve(dir)).toBeNull();
    expect((await worldOf(dir)).comments).toHaveLength(2);

    // What was finished before is still there when a person says to go on.
    await person(dir);
    expect(await serve(dir)).toBeNull();
    expect((await worldOf(dir)).pulls).toHaveLength(1);
    expect((await read(dir, "events")).filter((e) => e.startsWith("build "))).toHaveLength(1);
  });
});
