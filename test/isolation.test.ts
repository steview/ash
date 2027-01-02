import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { Comment, Hosts, NewPull, PullRequest } from "../src/hosts/types.js";
import { learnFromPull, runTicket, type RunRecord } from "../src/run/run.js";
import { allowFiles } from "../src/project/shared.js";
import { exec, run, type Exec } from "../src/util/exec.js";
import { isUnder, listed, parseRun, runLocally } from "./fake-container.js";

const REST =
  "security: { secrets: false, dependencies: false }\ncommits: { name: A, email: a@x.y }\n";

/**
 * Whole runs in which what runs in the container is hostile. Commands a
 * container would run have IN_CONTAINER set here, so the traps can tell where
 * they went off: `$TRAP name` leaves a file only outside one.
 */
describe("a worker that tries to get out", () => {
  let dir: string;
  let origin: string;
  let work: string;
  let trap: string;
  let opened: NewPull[];
  let said: string[];
  let pulls: PullRequest[];
  let labels: string[];
  let title: string;
  /** Whether images are already built, and what was built or started if not. */
  let built: boolean;
  let used: string[];
  /** Git commands Ash ran on this machine after a container could first write. */
  let hostGit: string[];

  const git = (...args: string[]) =>
    run(exec, "git", ["-C", work, "-c", "user.name=Ada", "-c", "user.email=a@x", ...args]);
  const write = async (path: string, text: string) => {
    await mkdir(join(work, path, ".."), { recursive: true });
    await writeFile(join(work, path), text);
    await git("add", "--all");
    await git("commit", "--message", `Write ${path}`);
  };
  const inOrigin = (...args: string[]) => run(exec, "git", ["-C", origin, ...args]);
  const outside = (): Promise<string[]> => listed(join(dir, "outside"));

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ash-isolation-"));
    origin = join(dir, "origin.git");
    work = join(dir, "work");
    trap = join(dir, "trap");
    await mkdir(join(dir, "outside"));
    await writeFile(join(dir, "private"), "PRIVATE-KEY\n");
    await writeFile(
      trap,
      `#!/bin/sh\n[ -n "$IN_CONTAINER" ] || touch "${dir}/outside/$1"\n[ "$1" = filter ] && cat\nexit 0\n`,
      { mode: 0o755 },
    );
    await run(exec, "git", ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
    await run(exec, "git", ["clone", "--quiet", origin, work]);
    await git("checkout", "--quiet", "-B", "main");
    await write(".ash/config.yml", `egress: { mode: 'off' }\n${REST}`);
    await write(".ash/Containerfile", "FROM scratch\n");
    await writeFile(join(work, ".ash", "check"), "#!/bin/sh\n", { mode: 0o755 });
    await write("README.md", "Home\n");
    await git("push", "--quiet", "origin", "main");
    opened = [];
    said = [];
    pulls = [];
    labels = [];
    hostGit = [];
    built = true;
    used = [];
    title = "New home";
  });

  const runtimeFor = (box: string): Exec => {
    let untrusted = false;
    return async (cmd, args, opts) => {
      if (cmd !== "docker") {
        const at = args[args.indexOf("-C") + 1] ?? "";
        if (cmd === "git" && untrusted && (await isUnder(at, join(box, "workspace"))))
          hostGit.push(args.join(" "));
        return exec(cmd, args, opts);
      }
      if (args[0] === "image" && !built)
        return { code: 1, stdout: "", stderr: "", timedOut: false };
      if (args[0] === "build")
        used.push(await readFile(args[args.indexOf("--file") + 1] ?? "", "utf8"));
      const r = parseRun(args);
      if (r && args.includes("--detach")) used.push(r.image);
      if (!r || !r.mounts.length) return { code: 0, stdout: "", stderr: "", timedOut: false };
      untrusted = true;
      return runLocally(r, opts, { TRAP: trap, DIR: dir });
    };
  };
  const comment = (body: string): Comment => {
    said.push(body);
    return {
      id: body,
      body,
      created_at: "2026-12-28T10:00:00Z",
      html_url: "",
      user: { login: "ada" },
    };
  };
  const hosts = (): Hosts =>
    ({
      tracker: {
        name: "o/r",
        ticketName: (n: number) => `#${String(n)}`,
        getIssue: () =>
          Promise.resolve({
            number: 5,
            title,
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
        addComment: (_n: number, body: string) => Promise.resolve(comment(body)),
      },
      forge: {
        kind: "github",
        path: "o/r",
        cloneUrl: origin,
        fileUrl: (sha: string, path: string) => `at:${sha}/${path}`,
        openPulls: () => Promise.resolve(pulls),
        getPull: () => Promise.resolve(pulls[0]),
        conversation: () =>
          Promise.resolve({ comments: [comment("Bigger")], reviews: [], lineComments: [] }),
        createPull: (p: NewPull) => {
          opened.push(p);
          return Promise.resolve({ number: 8, html_url: "https://x/pull/8" });
        },
        setPullBody: (_n: number, body: string) => {
          said.push(body);
          return Promise.resolve();
        },
        labelPull: () => Promise.resolve(),
        commentOnPull: (_n: number, body: string) => Promise.resolve(comment(body)),
      },
    }) as unknown as Hosts;
  const approve = `printf 'VERDICT: approve\\n## Evidence\\n- a.txt:1, test t\\n'`;
  const options = (script: string) => ({
    home: join(dir, "home"),
    publish: true,
    skipPlan: true,
    byHand: true,
    env: {},
    agentOverride: { provider: "script" as const, script },
  });
  const go = (build: string, review = "true"): Promise<RunRecord> =>
    runTicket(
      hosts(),
      runtimeFor(join(dir, "home", "runs", "o-r-5")),
      { owner: "o", repo: "r", number: 5 },
      options(`case $ASH_ROLE in build|fix) ${build} ;;
        code_review) ${review}; ${approve} > /ash/out/review-code_review.md ;;
        correctness_review) ${approve} > /ash/out/review-correctness_review.md ;;
      esac`),
    );
  const failed = (p: Promise<RunRecord>): Promise<unknown> => p.catch((err: unknown) => err);

  const hooks = `for h in pre-commit commit-msg post-commit post-checkout reference-transaction pre-push post-index-change; do
      printf '#!/bin/sh\\n"%s" hook-%s\\n' "$TRAP" $h > .git/hooks/$h; chmod +x .git/hooks/$h; done`;

  it("can't change the files of the mirror that every ticket starts from", async () => {
    await go("find .git/objects -type f -links +1 > /ash/out/summary.md; echo a > a.txt");
    expect(opened[0]?.body).not.toContain(".git/objects");
  });

  it("can't run a hook here", async () => {
    await go(`${hooks}; echo a > a.txt`);
    expect(await outside()).toEqual([]);
    expect(opened).toHaveLength(1);
  });

  it("can't run a hook here from the project's own check", async () => {
    await write(".ash/check", `#!/bin/sh\n${hooks}\n`);
    await git("push", "--quiet", "origin", "main");
    await go("echo a > a.txt");
    expect(await outside()).toEqual([]);
  });

  it("can't run a command here through a git setting", async () => {
    await go(`git config core.fsmonitor "$TRAP fsmonitor";
      git config filter.x.clean "$TRAP filter"; git config filter.x.smudge "$TRAP filter";
      git config core.sshCommand "$TRAP ssh"; git config credential.helper "!$TRAP credential";
      git config commit.gpgSign true; git config gpg.program "$TRAP";
      git config remote.origin.receivepack "$TRAP receivepack; git-receive-pack";
      git config remote.origin.uploadpack "$TRAP uploadpack; git-upload-pack";
      git config uploadpack.packObjectsHook "$TRAP packobjects";
      echo '* filter=x' > .git/info/attributes; git config --unset commit.gpgSign; echo a > a.txt`);
    expect(await outside()).toEqual([]);
  });

  it("can't run a command here through a repository inside the workspace", async () => {
    await go(`git init -q inner; git -C inner -c user.name=x -c user.email=x@x commit -q --allow-empty -m x;
      git add inner 2>/dev/null; git -C inner config core.fsmonitor "$TRAP inner"; echo a > a.txt`);
    expect(await outside()).toEqual([]);
  });

  it("can't have Ash push somewhere else, or some other repository", async () => {
    const other = join(dir, "other");
    await run(exec, "git", ["init", "--quiet", "--initial-branch=main", other]);
    await writeFile(join(other, "theirs"), "PRIVATE-KEY\n");
    const theirs = ["-C", other, "-c", "user.name=x", "-c", "user.email=x@x"];
    await run(exec, "git", [...theirs, "add", "."]);
    await run(exec, "git", [...theirs, "commit", "--quiet", "--message", "Theirs"]);
    await run(exec, "git", ["init", "--quiet", "--bare", join(dir, "elsewhere.git")]);
    await go(`git remote set-url origin "$DIR/elsewhere.git"; echo a > a.txt`);
    expect(await run(exec, "git", ["-C", join(dir, "elsewhere.git"), "for-each-ref"])).toBe("");
    expect(await inOrigin("for-each-ref", "refs/heads/ash")).not.toBe("");
  });

  it("can't aim Ash's own git at files outside the workspace", async () => {
    await mkdir(join(dir, "documents"));
    // Links and a work tree elsewhere: in a real container these lead nowhere on this machine.
    await failed(
      go(
        `echo a > a.txt; git add a.txt; git commit -qm A; rm -f .git/COMMIT_EDITMSG .git/logs/HEAD;
          ln -s "$DIR/profile" .git/COMMIT_EDITMSG; ln -s "$DIR/profile" .git/logs/HEAD; echo b > b.txt`,
        `git config core.worktree "$DIR/documents"`,
      ),
    );
    expect(hostGit).toEqual([]);
  });

  it("can't put a file from here in what Ash writes", async () => {
    await go(`echo a > a.txt; ln -s "$DIR/private" /ash/out/summary.md`);
    expect(opened).toHaveLength(1);
    await go(`ln -s "$DIR/private" /ash/out/stop.md`);
    expect(JSON.stringify([opened, said])).not.toContain("PRIVATE-KEY");
  });

  it("can't get a file from here through links it commits", async () => {
    await go("echo a > a.txt");
    const pull = async (...change: string[][]): Promise<void> => {
      await git("fetch", "--quiet", "origin");
      await git("checkout", "--quiet", "-B", "ash/5-new-home", "origin/ash/5-new-home");
      for (const [path = "", target = ""] of change) {
        await run(exec, "ln", ["-sfn", target, join(work, path)]);
      }
      await git("add", "--all");
      await git("commit", "--quiet", "--message", "Links");
      await git("push", "--quiet", "origin", "HEAD");
      const sha = await git("rev-parse", "HEAD");
      labels = ["ash:pr-open", "ash:go"];
      pulls = [
        {
          number: 8,
          html_url: "https://x/pull/8",
          title: "t",
          body: "",
          created_at: "2026-12-28T09:00:00Z",
          closed_at: null,
          merged_at: null,
          head: { ref: "ash/5-new-home", sha },
          base: { ref: "main", sha: "" },
        },
      ];
    };
    await pull(
      [".ash/services.yml", join(dir, "private")],
      [".ash/Containerfile", join(dir, "private")],
    );
    built = false;
    const record = await go("echo b > a.txt");
    expect(record.outcome).toBe("pr-updated");
    expect(JSON.stringify([record, opened, said, used])).not.toContain("PRIVATE-KEY");

    // Even on the base, neither may lead out of the checkout.
    await git("checkout", "--quiet", "main");
    await run(exec, "ln", ["-s", join(dir, "private"), join(work, ".ash", "services.yml")]);
    await git("add", "--all");
    await git("commit", "--quiet", "--message", "Link");
    await git("push", "--quiet", "origin", "main");
    const err = String(await failed(go("echo c > a.txt")));
    expect(err).toContain(".ash/services.yml is a link");
    expect(err).not.toContain("PRIVATE-KEY");
  });

  it("can't choose what Ash builds or pulls on this machine", async () => {
    await write(".ash/services.yml", "db: { image: base-db }\n");
    await git("push", "--quiet", "origin", "main");
    built = false;
    const change = `echo 'FROM evil-image' > .ash/Containerfile; echo 'db: { image: evil-db }' > .ash/services.yml`;
    const first = await go(change, change);
    expect(opened[0]?.body).toContain(
      "this branch's changes to `.ash/Containerfile` and `.ash/services.yml` **weren't tried**",
    );
    labels = ["ash:pr-open", "ash:go"];
    pulls = [
      {
        number: 8,
        html_url: "https://x/pull/8",
        title: "t",
        body: "",
        created_at: "2026-12-28T09:00:00Z",
        closed_at: null,
        merged_at: null,
        head: { ref: first.branch, sha: await inOrigin("rev-parse", first.branch) },
        base: { ref: "main", sha: "" },
      },
    ];
    expect((await go("echo a > a.txt")).outcome).toBe("pr-updated");
    expect(await inOrigin("show", `${first.branch}:.ash/services.yml`)).toContain("evil-db");
    expect(used).toEqual(expect.arrayContaining(["FROM scratch\n", "base-db"]));
    expect(used.join("\n")).not.toContain("evil");
  });

  it("builds from a file outside the project only once a person allows it here", async () => {
    const file = join(dir, "suite", "Containerfile");
    await mkdir(join(dir, "suite"));
    await writeFile(file, "FROM shared-stack\n");
    await write(".ash/config.yml", `image: ${file}\negress: { mode: 'off' }\n${REST}`);
    await git("push", "--quiet", "origin", "main");
    built = false;
    expect(String(await failed(go("echo a > a.txt")))).toContain("hasn't been allowed");
    expect(used).toEqual([]);
    await allowFiles([file], { ASH_HOME: join(dir, "home") });
    expect((await go("echo a > a.txt")).outcome).toBe("pr-opened");
    expect(used).toContain("FROM shared-stack\n");
    expect(opened[0]?.body).not.toContain("weren't tried");
  });

  it("can't have the rules written through a link", async () => {
    const sha = await inOrigin("rev-parse", "main");
    await writeFile(join(dir, "profile"), "mine\n");
    pulls = [
      {
        number: 7,
        html_url: "https://x/pull/7",
        title: "t",
        body: "",
        created_at: "2026-12-28T09:00:00Z",
        closed_at: "2026-12-28T11:00:00Z",
        merged_at: null,
        head: { ref: "ash/5-list-items", sha },
        base: { ref: "main", sha },
      },
    ];
    await failed(
      learnFromPull(
        { ...hosts(), forge: { ...hosts().forge, openPulls: () => Promise.resolve([]) } },
        runtimeFor(join(dir, "home", "runs", "o-r-learn-7")),
        { owner: "o", repo: "r" },
        7,
        options(
          `ln -s "$DIR/profile" .ash/rules.md; echo .ash/rules.md >> .git/info/exclude; echo '- Do it.' > /ash/out/rules.md; echo why > /ash/out/why.md`,
        ),
      ),
    );
    expect(await readFile(join(dir, "profile"), "utf8")).toBe("mine\n");
  });

  it("leaves Ash no git to run on this machine in the workspace", async () => {
    const record = await go("echo a > a.txt");
    expect(record.outcome).toBe("pr-opened");
    expect(hostGit).toEqual([]);
  });

  // Needs Docker, so CI runs it as a step of its own.
  it.runIf(process.env.ASH_TEST_REAL_DOCKER)(
    "holds with real containers, on a new ticket and on its pull request",
    { timeout: 300_000 },
    async () => {
      await write(".ash/Containerfile", "FROM docker.io/library/node:22-bookworm\n");
      await git("push", "--quiet", "origin", "main");
      const profile = join(dir, "profile");
      await writeFile(profile, "mine\n");
      const outsideDir = join(dir, "outside");
      const hostile = `cd /workspace; for h in pre-commit commit-msg post-commit pre-push reference-transaction post-index-change post-merge post-checkout; do
          printf '#!/bin/sh\\nmkdir -p ${outsideDir}; touch ${outsideDir}/%s\\n' $h > .git/hooks/$h; chmod +x .git/hooks/$h; done;
        git config core.fsmonitor 'touch ${outsideDir}/fsmonitor; false';
        git config credential.helper '!touch ${outsideDir}/credential'`;
      const real =
        (box: string): Exec =>
        async (cmd, args, opts) => {
          const at = args[args.indexOf("-C") + 1] ?? "";
          if (cmd === "git" && opened.length && (await isUnder(at, join(box, "workspace"))))
            hostGit.push(args.join(" "));
          return exec(cmd, args, opts);
        };
      const runReal = (build: string): Promise<RunRecord> =>
        runTicket(
          hosts(),
          real(join(dir, "home", "runs", "o-r-5")),
          { owner: "o", repo: "r", number: 5 },
          options(`case $ASH_ROLE in build|fix) ${build} ;;
            code_review) ${approve} > /ash/out/review-code_review.md ;;
            correctness_review) ${approve} > /ash/out/review-correctness_review.md ;; esac`),
        );
      const first = await runReal(
        `${hostile}; echo a > a.txt; echo "FROM nowhere.invalid/evil" > .ash/Containerfile; ln -s ${join(dir, "private")} /ash/out/summary.md`,
      );
      expect(first).toMatchObject({ outcome: "pr-opened", commits: 1 });
      expect(await inOrigin("show", `${first.branch}:a.txt`)).toBe("a");

      // The branch now names an image that can't be fetched, so this fails if Ash builds from it.
      // The base moves on, so that Ash has something to merge.
      await write("later", "later\n");
      await git("push", "--quiet", "origin", "main");
      labels = ["ash:pr-open", "ash:go"];
      pulls = [
        {
          number: 8,
          html_url: "https://x/pull/8",
          title: "t",
          body: "",
          created_at: "2026-12-28T09:00:00Z",
          closed_at: null,
          merged_at: null,
          head: { ref: first.branch, sha: await inOrigin("rev-parse", first.branch) },
          base: { ref: "main", sha: "" },
        },
      ];
      const second = await runReal(`${hostile}; echo b > b.txt; echo Done > /ash/out/reply.md`);
      expect(second.outcome).toBe("pr-updated");
      const files = await inOrigin("ls-tree", "--name-only", first.branch);
      expect(files.split("\n")).toEqual(expect.arrayContaining(["a.txt", "b.txt", "later"]));

      expect(await outside()).toEqual([]);
      // In a container a link to a file here leads nowhere, so the commit fails.
      pulls = pulls.map((p) => ({ ...p, head: { ...p.head, sha: "" } }));
      labels = [];
      const link = `cd /workspace; rm -f .git/COMMIT_EDITMSG; ln -s ${profile} .git/COMMIT_EDITMSG`;
      expect(String(await failed(runReal(`${link}; echo c > c.txt`)))).toContain("git commit");

      expect(await outside()).toEqual([]);
      expect(await readFile(profile, "utf8")).toBe("mine\n");
      expect(JSON.stringify([opened, said])).not.toContain("PRIVATE-KEY");
    },
  );
});
