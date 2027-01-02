import {
  appendFile,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { whyNotHosted } from "../src/daytona/fit.js";
import { Daytona } from "../src/daytona/client.js";
import { DaytonaMachine } from "../src/daytona/machine.js";
import { listFolder } from "../src/daytona/tar.js";
import { EXTRA_CA_FILE, trustingContainerfile } from "../src/docker/images.js";
import type { Comment, Hosts, NewPull } from "../src/hosts/types.js";
import { ConfigSchema } from "../src/project/config.js";
import { doctor } from "../src/project/doctor.js";
import { workerUser } from "../src/run/machine.js";
import { runTicket, type RunOptions, type RunRecord } from "../src/run/run.js";
import { exec, run, type Exec } from "../src/util/exec.js";
import { parseRun, runLocally } from "./fake-container.js";
import { containerAsMachine, FakeDaytona } from "./fake-daytona.js";
import { fakeScanner } from "./fake-scanners.js";

const ok = { code: 0, stdout: "", stderr: "", timedOut: false };
const TOKEN = "sk-ant-oat01-real-value";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ash-daytona-"));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

const owner = { uid: Number(workerUser().uid), gid: Number(workerUser().gid) };

describe("a machine in Daytona", () => {
  let fake: FakeDaytona;
  let machine: DaytonaMachine;
  let lines: string[];
  let folder: string;
  const retry = { sleep: () => Promise.resolve() };

  beforeEach(async () => {
    lines = [];
    folder = join(dir, "out");
    await mkdir(folder);
    fake = new FakeDaytona(join(dir, "vm"), () => Promise.resolve(ok));
    vi.stubGlobal("fetch", fake.fetch);
    machine = new DaytonaMachine(new Daytona("key", retry), {
      run: "o-r-5",
      cores: 2,
      memoryGb: 8,
      log: (l) => lines.push(l),
      owner,
      once: [join(dir, "workspace")],
      apart: [join(dir, "home")],
      retry,
    });
    await machine.start();
  });

  const there = async (path = folder): Promise<string> => fake.local(await machine.send(path));

  it("asks for one that deletes itself", () => {
    const asked = fake.calls.find((c) => c.startsWith("POST /sandboxes {")) ?? "";
    expect(JSON.parse(asked.slice(16))).toMatchObject({
      image: "img_1",
      labels: { ash: "run", run: "o-r-5" },
      cores_max: 2,
      memory_max_mib: 8192,
      lifecycle_policy: {
        timeout_seconds: 43_200,
        on_timeout: "delete",
        idle_expiry_seconds: 1800,
        on_idle_timeout: "delete",
      },
    });
  });

  it("copies a folder there as it is, and then only what changes", async () => {
    const long = `${"long-folder-name/".repeat(9)}${"n".repeat(120)}`;
    await mkdir(join(folder, long, ".."), { recursive: true });
    await writeFile(join(folder, long), "deep");
    await writeFile(join(folder, "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
    await writeFile(join(folder, "ünï codé $(x)"), "é");
    await writeFile(join(folder, "gone"), "");
    await symlink("run.sh", join(folder, "link"));
    const copy = await there();
    const shape = async (root: string) =>
      (await listFolder(root)).map((e) => [
        e.path,
        e.type,
        e.mode & 0o777,
        e.link,
        e.type === "file" ? e.size : 0,
      ]);
    const files = (root: string) => shape(root).then((all) => all.filter((e) => e[1] !== "link"));
    expect(await files(copy)).toEqual(await files(folder));
    expect((await listFolder(copy)).find((e) => e.path === "link")?.link).toBe("run.sh");
    expect(await readFile(join(copy, long), "utf8")).toBe("deep");
    expect((await lstat(join(copy, "run.sh"))).uid).toBe(
      process.getuid?.() === 0 ? 1000 : owner.uid,
    );

    const before = fake.calls.length;
    await there();
    expect(fake.calls).toHaveLength(before);

    await rm(join(folder, "gone"));
    await rm(join(folder, "run.sh"));
    await mkdir(join(folder, "run.sh"));
    await writeFile(join(folder, "run.sh", "new"), "new");
    await there();
    expect(await files(copy)).toEqual(await files(folder));
    expect(fake.calls.slice(before).filter((c) => c.includes("/files/upload"))).toHaveLength(1);
  });

  it("brings back files only, whatever a worker leaves", async () => {
    await writeFile(join(folder, "old"), "old");
    await mkdir(join(folder, "was-folder"));
    await writeFile(join(folder, "was-folder", "x"), "x");
    const copy = await there();
    await writeFile(join(dir, "private"), "PRIVATE");
    await rm(join(copy, "old"));
    await rm(join(copy, "was-folder"), { recursive: true });
    await writeFile(join(copy, "was-folder"), "now a file");
    await mkdir(join(copy, "sub"));
    await writeFile(join(copy, "sub", "bytes"), Buffer.from([0, 255, 128]));
    await writeFile(join(copy, "two\nlines"), "odd");
    await mkdir(join(copy, ".git"));
    await writeFile(join(copy, ".git", "config"), "bad");
    await symlink(join(dir, "private"), join(copy, "link"));
    await symlink(dir, join(copy, "folder-link"));
    await machine.fetch(folder);
    expect((await readdir(folder)).sort()).toEqual(["sub", "was-folder"]);
    expect(await readFile(join(folder, "was-folder"), "utf8")).toBe("now a file");
    expect([...(await readFile(join(folder, "sub", "bytes")))]).toEqual([0, 255, 128]);

    // What came back isn't sent again, nor fetched again until it changes.
    const before = fake.calls.length;
    await there();
    await machine.fetch(folder);
    const after = fake.calls.slice(before);
    expect(after.filter((c) => c.includes("/files/"))).toEqual([]);
    await writeFile(join(copy, "was-folder"), "changed");
    await machine.fetch(folder);
    expect(await readFile(join(folder, "was-folder"), "utf8")).toBe("changed");
  });

  it("leaves the workspace and the agent's home there", async () => {
    for (const name of ["workspace", "home"]) {
      await mkdir(join(dir, name));
      await writeFile(join(dir, name, "here"), "");
      const copy = await there(join(dir, name));
      expect(await readdir(copy)).toEqual(name === "home" ? [] : ["here"]);
      await writeFile(join(copy, "there"), "");
      await machine.fetch(join(dir, name));
      expect(await readdir(join(dir, name))).toEqual(["here"]);
      await rm(join(dir, name, "here"));
      await there(join(dir, name));
      expect(await readdir(copy)).toContain("there");
    }
    await machine.put(join(dir, "workspace"), "a/b.md", "text");
    expect(await readFile(join(await there(join(dir, "workspace")), "a/b.md"), "utf8")).toBe(
      "text",
    );
    expect(await machine.has(join(dir, "workspace"), "a/b.md")).toBe(true);
    expect(await machine.has(join(dir, "workspace"), "a/c.md")).toBe(false);
  });

  it("gives back a command's output whole, and how it ended", async () => {
    const seen: string[] = [];
    const script = `i=0; while [ $i -lt 9000 ]; do echo "é$i-ü-long-enough"; i=$((i+1)); done; echo oops >&2; exit 3`;
    const logFile = join(dir, "log");
    const r = await machine.exec("sh", ["-c", script], { logFile, onLine: (l) => seen.push(l) });
    expect([r.code, r.stderr, r.timedOut]).toEqual([3, "oops\n", false]);
    expect(seen).toEqual(r.stdout.trimEnd().split("\n"));
    expect(seen).toHaveLength(9000);
    expect(r.stdout).not.toContain("\uFFFD");
  });

  it("says so when Daytona no longer has all of the output", async () => {
    fake.forgetful = true;
    const r = await machine.exec("sh", ["-c", "sleep 0.1; yes | head -c 200000"]);
    expect(r.stdout.length).toBeLessThan(200_000);
    expect(r.stderr).toContain("Some of the output was lost");
  });

  it("never runs a command twice when an answer gets lost", async () => {
    let first = true;
    fake.fault = (call) => {
      if (!call.includes("/processes?waitMs") || !first) return undefined;
      first = false;
      return "lost";
    };
    await machine.exec("sh", ["-c", `echo once >> ${join(dir, "count")}`]);
    expect(await readFile(join(dir, "count"), "utf8")).toBe("once\n");
  });

  it("keeps a secret's value out of the machine, and deletes both", async () => {
    const ca = await machine.giveSecrets([
      { env: "A_TOKEN", value: TOKEN, hosts: ["api.test", "models.test:443"] },
    ]);
    expect(ca).toBe("DAYTONA-CA\n");
    expect(fake.secrets.get("ash-o-r-5-a-token")).toMatchObject({
      value: TOKEN,
      domains: ["api.test", "models.test"],
    });
    expect((await machine.exec("sh", ["-c", "echo $A_TOKEN"])).stdout).toBe(
      "stand-in-for-A_TOKEN\n",
    );
    await machine.stop();
    expect(fake.boxes.map((b) => b.status)).toEqual(["deleted"]);
    expect(fake.secrets.size).toBe(0);
  });

  it("says what it couldn't delete", async () => {
    await machine.giveSecrets([{ env: "A_TOKEN", value: TOKEN, hosts: ["api.test"] }]);
    fake.fault = (call) => (call.startsWith("DELETE") ? 403 : undefined);
    await machine.stop();
    expect(lines.join("\n")).toMatch(/sandbox box-1 is deleted: .*No, thank you/);
    expect(lines.join("\n")).toMatch(/couldn't delete the secret ash-o-r-5-a-token/);
    expect(lines.join("\n")).not.toContain(TOKEN);
  });

  it("clears up after a run that was cut off, and only after that", async () => {
    const old = { value: "x", domains: [], updated_at: "2026-01-01T00:00:00Z" };
    fake.secrets.set("ash-o-r-4-a", old).set("mine", old);
    fake.secrets.set("ash-o-r-3-a", old);
    fake.secrets.set("ash-o-r-6-a", { ...old, updated_at: new Date().toISOString() });
    fake.boxes.push({
      id: "other",
      status: "running",
      labels: { ash: "run", run: "o-r-6" },
      secrets: new Map(),
    });
    await machine.start();
    expect(fake.boxes.map((b) => [b.id, b.status])).toEqual([
      ["box-1", "deleted"],
      ["other", "running"],
      [expect.stringMatching(/^box-/), "running"],
    ]);
    expect([...fake.secrets.keys()]).toEqual(["mine", "ash-o-r-6-a"]);
  });
});

describe("whether a project can use Daytona", () => {
  const env = { DAYTONA_API_KEY: "key" };
  const withEndpoint = (url: string) =>
    ConfigSchema.parse({
      sandbox: "daytona",
      agent: { provider: "opencode", model: "m", endpoint: { url, context: 32_000 } },
    });

  it("needs a key, and a model server it can reach safely", () => {
    const config = ConfigSchema.parse({ sandbox: "daytona" });
    expect(whyNotHosted(config, {})).toContain("DAYTONA_API_KEY");
    expect(whyNotHosted(config, env)).toBeUndefined();
    expect(whyNotHosted(withEndpoint("http://localhost:1234/v1"), env)).toContain("this machine");
    const keyed = { ...env, ASH_ENDPOINT_API_KEY: "k" };
    expect(whyNotHosted(withEndpoint("http://models.test/v1"), env)).toBeUndefined();
    expect(whyNotHosted(withEndpoint("http://models.test/v1"), keyed)).toContain("HTTPS");
    expect(whyNotHosted(withEndpoint("https://models.test/v1"), keyed)).toBeUndefined();
  });

  it("is something ash doctor looks at, in place of Docker here", async () => {
    await mkdir(join(dir, ".ash"));
    await writeFile(join(dir, ".ash", "config.yml"), "sandbox: daytona\n");
    const fake = new FakeDaytona(join(dir, "vm"), () => Promise.resolve(ok));
    vi.stubGlobal("fetch", fake.fetch);
    const look = async (e: NodeJS.ProcessEnv = env): Promise<string> => {
      const { findings } = await doctor({ exec, env: e, nodeVersion: "24.0.0", dir });
      return findings.map((f) => `${f.status} ${f.what} ${f.fix ?? ""}`).join("\n");
    };
    expect(await look()).toContain("ok Daytona accepts DAYTONA_API_KEY");
    expect(await look()).not.toContain("Docker");
    expect(await look({})).toContain("fail sandbox: daytona needs DAYTONA_API_KEY");
    expect(await look({ DAYTONA_API_KEY: "wrong" })).toMatch(/fail .* 401.*check DAYTONA_API_KEY/);
    fake.permissions.pop();
    fake.secrets.set("ash-o-r-5-a", {
      value: "x",
      domains: [],
      updated_at: "2026-01-01T00:00:00Z",
    });
    expect(await look()).toMatch(/warn .*allow delete:secrets/);
    expect(await look()).toMatch(/warn Daytona has 0 sandboxes and 1 secrets .*ash-o-r-5-a/);
  });
});

/** An agent that does a little work, and says what it can reach on the network. */
const PROBE = String.raw`case $ASH_ROLE in
  build)
    echo a > a.txt; echo Added a > /ash/out/summary.md; id -u > /cache/id || exit 1
    cat > /tmp/probe.js <<'END'
const net = require("net");
const reach = (host, port, met) => new Promise((done) => {
  const s = net.connect(port, host, () => met(s, done));
  s.setTimeout(3000, () => s.destroy(new Error("timeout")));
  s.on("error", () => { console.log("SHUT " + host); done(); });
});
const reached = (host) => (s, done) => { console.log("REACHED " + host); s.destroy(); done(); };
(async () => {
  await reach("ash-egress", 3128, (s, done) => {
    s.write("CONNECT example.com:443 HTTP/1.1\r\nHost: example.com\r\n\r\n");
    s.on("data", (d) => { console.log("PROXY " + String(d).split("\r")[0]); s.destroy(); done(); });
  });
  await reach("db", 6379, reached("db"));
  const own = Object.values(require("os").networkInterfaces()).flat().find((a) => !a.internal);
  const gateway = own.address.replace(/\d+$/, "1");
  for (const host of [gateway, "172.17.0.1", "1.1.1.1"]) await reach(host, 22222, reached(host));
})();
END
    node /tmp/probe.js ;;
  *_review) printf 'VERDICT: approve\n## Evidence\n- a.txt:1, test t\n' > /ash/out/review-$ASH_ROLE.md ;;
esac`;

/** Whole runs, whose containers all run on the stand-in's machine. */
describe("a run in Daytona", { timeout: 60_000 }, () => {
  let origin: string;
  let work: string;
  let fake: FakeDaytona;
  let opened: NewPull[];
  let said: string[];
  let lines: string[];
  /** What was done in containers, and with which agent session. */
  let did: string[];
  let built: string[];
  let failPush: number;
  let verdicts: string[];

  const git = (...args: string[]) =>
    run(exec, "git", ["-C", work, "-c", "user.name=Ada", "-c", "user.email=a@x", ...args]);
  const inOrigin = (...args: string[]) => run(exec, "git", ["-C", origin, ...args]);

  beforeEach(async () => {
    origin = join(dir, "origin.git");
    work = join(dir, "work");
    opened = [];
    said = [];
    lines = [];
    did = [];
    built = [];
    failPush = 0;
    verdicts = [];
    await run(exec, "git", ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
    await run(exec, "git", ["clone", "--quiet", origin, work]);
    await git("checkout", "--quiet", "-B", "main");
    await mkdir(join(work, ".ash"));
    await writeFile(
      join(work, ".ash", "config.yml"),
      "sandbox: daytona\ncaches: [/cache]\ncommits: { name: A, email: a@x.y }\n",
    );
    await writeFile(join(work, ".ash", "Containerfile"), "FROM stack\n");
    await writeFile(join(work, ".ash", "services.yml"), "db: { image: a-db }\n");
    await writeFile(join(work, ".ash", "check"), "#!/bin/sh\ntest ! -e broken\n", { mode: 0o755 });
    await git("add", "--all");
    await git("commit", "--quiet", "--message", "Start");
    await git("push", "--quiet", "origin", "main");

    // The agent's command in the sandbox. It says what it was called with and does the work.
    const bin = join(dir, "bin");
    await mkdir(bin);
    await writeFile(
      join(bin, "claude"),
      `#!/bin/sh
echo "$ASH_ROLE $CLAUDE_CODE_OAUTH_TOKEN $*" >> "${dir}/agent-calls"
[ -n "$IN_CONTAINER" ] || touch "${dir}/outside"
case $ASH_ROLE in
  build) echo a > a.txt; echo Added a > "$OUT/summary.md" ;;
  fix) echo b >> a.txt ;;
  *_review) v=$(head -1 "${dir}/verdicts" 2>/dev/null); sed -i.bak 1d "${dir}/verdicts" 2>/dev/null
    printf 'VERDICT: %s\\n## Evidence\\n- a.txt:1, test t\\n' "\${v:-approve}" > "$OUT/review-$ASH_ROLE.md" ;;
esac
`,
    );
    await chmod(join(bin, "claude"), 0o755);
    const docker: Exec = async (_cmd, args, opts) => {
      if (args[0] === "image") return { ...ok, code: 1 };
      if (args[0] === "build") {
        const file = args[args.indexOf("--file") + 1] ?? "";
        built.push(`${args[args.indexOf("--tag") + 1] ?? ""}: ${await readFile(file, "utf8")}`);
      }
      if (args[0] === "pull") built.push(`pull ${args.at(-1) ?? ""}`);
      const scanned = await fakeScanner(args);
      if (scanned) return scanned;
      const r = parseRun(args);
      if (!r?.mounts.length) return ok;
      const role = r.env.find((e) => e.startsWith("ASH_ROLE="))?.slice(9);
      if (role) did.push(role);
      const out = r.mounts.find(([target]) => target === "/ash/out")?.[1] ?? "";
      // Passed by name, so it has what the sandbox has.
      const named = r.env.filter((e) => !e.includes("="));
      const given = Object.fromEntries(named.map((n) => [n, opts?.env?.[n] ?? ""]));
      return runLocally(r, {}, { ...given, OUT: out, PATH: `${bin}:${process.env.PATH ?? ""}` });
    };
    fake = new FakeDaytona(join(dir, "vm"), docker);
    vi.stubGlobal("fetch", fake.fetch);
  });

  const execFn: Exec = async (cmd, args, opts) => {
    if (cmd === "docker") throw new Error("Docker isn't installed here");
    if (cmd === "git" && args.includes("push") && failPush > 0) {
      failPush -= 1;
      return { ...ok, code: 128, stderr: "fatal: Failed to connect to x port 443" };
    }
    return exec(cmd, args, opts);
  };
  const comment = (body: string): Comment => {
    said.push(body);
    return { id: 1, body, created_at: "2026-12-28T10:00:00Z", html_url: "", user: { login: "a" } };
  };
  const hosts = (): Hosts =>
    ({
      tracker: {
        name: "o/r",
        ticketName: (n: number) => `#${String(n)}`,
        getIssue: () =>
          Promise.resolve({ number: 5, title: "Add a", body: "", state: "open", labels: [] }),
        listComments: () => Promise.resolve([]),
        history: () => Promise.resolve({ released: [], written: [] }),
        branchKey: String,
        closingLine: () => "Closes #5",
        ensureLabels: () => Promise.resolve(),
        setLabels: () => Promise.resolve(),
        addComment: (_n: number, body: string) => Promise.resolve(comment(body)),
      },
      forge: {
        kind: "github",
        path: "o/r",
        cloneUrl: origin,
        fileUrl: () => "",
        openPulls: () => Promise.resolve([]),
        createPull: (p: NewPull) => {
          opened.push(p);
          return Promise.resolve({ number: 8, html_url: "https://x/pull/8" });
        },
        labelPull: () => Promise.resolve(),
      },
    }) as unknown as Hosts;
  const go = async (opts: Partial<RunOptions> = {}): Promise<RunRecord> => {
    await writeFile(join(dir, "verdicts"), verdicts.map((v) => `${v}\n`).join(""));
    return runTicket(
      hosts(),
      execFn,
      { owner: "o", repo: "r", number: 5 },
      {
        home: join(dir, "ash"),
        publish: true,
        skipPlan: true,
        byHand: true,
        env: { DAYTONA_API_KEY: "key", CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
        log: (l) => lines.push(l),
        ...opts,
      },
    );
  };
  const agentCalls = async (): Promise<string[]> =>
    (await readFile(join(dir, "agent-calls"), "utf8")).trim().split("\n");

  it("goes from ticket to pull request without Docker here, and leaves nothing there", async () => {
    verdicts = ["changes"];
    const record = await go();
    expect(record.outcome).toBe("pr-opened");
    expect(record.fixRounds).toBe(1);
    expect(record.gate.security?.secrets.status).toBe("done");
    expect(await inOrigin("show", "ash/5-add-a:a.txt")).toBe("a\nb");
    expect(opened[0]?.body).toContain("Added a");
    expect(fake.boxes.map((b) => b.status)).toEqual(["deleted"]);
    expect(fake.secrets.size).toBe(0);

    // The fix round carries on the builder's session, which is on the same machine.
    const calls = await agentCalls();
    const id = /--session-id (\S+)/.exec(calls[0] ?? "")?.[1] ?? "none";
    expect(calls.find((c) => c.startsWith("fix "))).toContain(`--resume ${id}`);
    // The agent's sign-in never gets there. Only the request that stores it has it.
    expect(calls.every((c) => c.split(" ")[1] === "stand-in-for-CLAUDE_CODE_OAUTH_TOKEN")).toBe(
      true,
    );
    const withToken = fake.calls.filter((c) => c.includes(TOKEN));
    expect(withToken).toHaveLength(1);
    expect(withToken[0]).toMatch(/^PUT \/secrets\/ash-o-r-5-claude-code-oauth-token /);
    expect(fake.calls.join("\n")).not.toContain(dir);

    // Everything from the internet comes before the secret does.
    const attached = fake.calls.findIndex((c) => /^PUT \/sandboxes\/\S+\/secrets/.test(c));
    const pulls = fake.calls.map((c, i) => (c.includes('"docker","pull"') ? i : -1));
    expect(Math.max(...pulls)).toBeLessThan(attached);
    expect(built).toEqual(
      expect.arrayContaining([
        "pull a-db",
        expect.stringMatching(/^ash-worker-r:\w+-ca: FROM ash-worker-r:\w+\n/),
      ]),
    );
    const network = fake.calls.find((c) => c.includes('"network","create"')) ?? "";
    expect(network).toContain("--internal");
    expect(network).toContain("gateway_mode_ipv4=isolated");
  });

  it("carries on with a new session once the machine that had the old one is gone", async () => {
    failPush = 1;
    verdicts = [];
    await expect(go({ comesBack: true })).rejects.toThrow("Failed to connect");
    expect(fake.boxes.map((b) => b.status)).toEqual(["deleted"]);
    const all = [...did];
    did = [];
    const record = await go({ carryOn: true });
    expect(all).toContain("build");
    expect(did).toEqual([]);
    expect(record.outcome).toBe("pr-opened");
    expect(await inOrigin("show", "ash/5-add-a:a.txt")).toBe("a");
  });

  it("starts the builder anew for a fix after Daytona broke off in between", async () => {
    verdicts = ["changes"];
    let down = false;
    fake.fault = (call) => {
      // Gone for good as soon as the builder is to fix something.
      if (call.includes("ASH_ROLE=fix")) down = true;
      return down ? 400 : undefined;
    };
    await expect(go({ comesBack: true })).rejects.toThrow("Daytona answered");
    fake.fault = () => undefined;
    verdicts = [];
    did = [];
    const record = await go({ carryOn: true });
    expect(record.outcome).toBe("pr-opened");
    expect(did[0]).toBe("fix");
    const fix = (await agentCalls()).find((c) => c.startsWith("fix ")) ?? "";
    expect(fix).toContain("--session-id");
    const prompt = await readFile(join(dir, "ash", "runs", "o-r-5", "in", "prompt-fix.md"), "utf8");
    expect(prompt).toContain("You are taking over work");
    // The first machine couldn't be deleted at the time, so the second run did it.
    expect(fake.boxes.map((b) => b.status)).toEqual(["deleted", "deleted"]);
    expect(fake.secrets.size).toBe(0);
  });

  it("clears up and carries on after Ash was killed in the middle of a fix", async () => {
    verdicts = ["changes"];
    const never = new Promise<never>(() => undefined);
    const killed = new Promise<void>((resolve) => {
      let dead = false;
      vi.stubGlobal("fetch", (async (input, init) => {
        const res = dead ? never : await fake.fetch(input, init);
        // The fix is running there, and from here on nothing in this run gets any further.
        if (did.includes("fix")) {
          dead = true;
          setTimeout(resolve, 20);
          return never;
        }
        return res;
      }) satisfies typeof fetch);
    });
    void go({ comesBack: true });
    await killed;
    vi.stubGlobal("fetch", fake.fetch);
    expect(fake.boxes.map((b) => b.status)).toEqual(["running"]);
    expect(fake.secrets.size).toBe(1);

    verdicts = [];
    did = [];
    const record = await go({ comesBack: true, carryOn: true });
    expect(record.outcome).toBe("pr-opened");
    expect(did[0]).toBe("fix");
    expect(did).not.toContain("build");
    expect(await inOrigin("show", "ash/5-add-a:a.txt")).toBe("a\nb");
    expect(opened).toHaveLength(1);
    expect(fake.boxes.map((b) => b.status)).toEqual(["deleted", "deleted"]);
    expect(fake.secrets.size).toBe(0);
  });

  it("keeps unpublished work in Ash's own repository", async () => {
    const record = await go({ publish: false });
    expect(record.outcome).toBe("tried");
    const store = join(dir, "ash", "runs", "o-r-5", "commits.git");
    expect(lines.join("\n")).toContain(`on ash/5-add-a in ${store}`);
    expect(await run(exec, "git", ["-C", store, "show", "ash/5-add-a:a.txt"])).toBe("a");
  });

  it("starts nothing without what it needs", async () => {
    await expect(go({ env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN } })).rejects.toThrow(
      "DAYTONA_API_KEY",
    );
    await expect(go({ env: { DAYTONA_API_KEY: "key" } })).rejects.toThrow("needs credentials");
    expect(fake.calls).toEqual([]);
  });

  it("deletes the sandbox when it can't be set up", async () => {
    fake.fault = (call) => (call.startsWith("PUT /secrets") ? 403 : undefined);
    await expect(go()).rejects.toThrow("No, thank you");
    expect(fake.boxes.map((b) => b.status)).toEqual(["deleted"]);
    expect(said.join("\n")).not.toContain(TOKEN);
  });

  // The machine is a container of the image Ash asks Daytona for, named by ASH_TEST_MACHINE.
  const name = process.env.ASH_TEST_MACHINE ?? "";
  it.skipIf(!name)("holds with a real Docker on the machine", { timeout: 600_000 }, async () => {
    await writeFile(
      join(work, ".ash", "Containerfile"),
      "FROM docker.io/library/node:22-bookworm\n",
    );
    const db = "db: { image: docker.io/library/redis:8-alpine, ready: redis-cli ping }\n";
    await writeFile(join(work, ".ash", "services.yml"), db);
    // The scanners come from a registry that not every machine for tests can reach.
    const scan = process.env.ASH_TEST_REAL_SCANNERS === "1";
    await appendFile(
      join(work, ".ash", "config.yml"),
      `security: { secrets: ${String(scan)}, dependencies: ${String(scan)} }\n`,
    );
    await git("commit", "--quiet", "--all", "--message", "For real");
    await git("push", "--quiet", "origin", "main");
    const pem = ["-keyout", join(dir, "key"), "-out", join(dir, "ca")];
    const cert = ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=Daytona", ...pem];
    await run(exec, "openssl", cert);
    const ca = await readFile(join(dir, "ca"), "utf8");
    const real = containerAsMachine(name, dir, ca);
    fake = new FakeDaytona(join(dir, "vm"), () => Promise.resolve(ok), real);
    vi.stubGlobal("fetch", fake.fetch);
    void real.exec("nc", ["-lk", "-p", "22222", "-e", "true"]);

    const record = await go({
      env: { DAYTONA_API_KEY: "key" },
      agentOverride: { provider: "script", script: PROBE },
    });
    expect(record).toMatchObject({ outcome: "pr-opened", commits: 1 });
    expect(record.gate).toMatchObject({
      check: true,
      security: { secrets: { status: scan ? "done" : "off" } },
    });
    expect(record.egress?.blocked).toEqual(["example.com"]);
    expect(await inOrigin("show", "ash/5-add-a:a.txt")).toBe("a");
    const log = await readFile(join(dir, "ash", "runs", "o-r-5", "logs", "build.log"), "utf8");
    expect(log).toContain("PROXY HTTP/1.1 403");
    // Something answers on every address of the machine, and a worker can't get to it.
    expect(log.match(/REACHED \S+/g)).toEqual(["REACHED db"]);
    expect(log.match(/SHUT \S+/g)).toHaveLength(3);

    // Once there are secrets, workers trust Daytona's certificate. That takes no network.
    const worker = /^(ash-worker-r:\w+)/m.exec(
      (await real.exec("docker", ["images", "--format", "{{.Repository}}:{{.Tag}}"])).stdout,
    )?.[1];
    await writeFile(join(dir, "Containerfile"), trustingContainerfile(worker ?? ""));
    await real.write("/srv/ash/trust/Containerfile", await readFile(join(dir, "Containerfile")));
    await real.write(`/srv/ash/trust/${EXTRA_CA_FILE}`, Buffer.from(ca));
    // As the file arrives from a machine whose files are private by default.
    await run(real.exec, "chmod", ["600", `/srv/ash/trust/${EXTRA_CA_FILE}`]);
    const build = ["build", "--network", "none", "--tag", "ash-trusting", "/srv/ash/trust"];
    await run(real.exec, "docker", [...build, "--file", "/srv/ash/trust/Containerfile"]);
    const verify = `openssl verify -CApath /etc/ssl/certs /usr/local/share/ca-certificates/${EXTRA_CA_FILE} && id -u`;
    const r = await real.exec("docker", ["run", "--rm", "ash-trusting", "sh", "-c", verify]);
    expect(r.stdout).toMatch(new RegExp(`OK\\n${String(owner.uid)}\\n$`));
  });
});
