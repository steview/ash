import { chmod, mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { GitHub } from "../src/github/client.js";
import { GitHubHost } from "../src/github/host.js";
import { GitLab, GitLabHost } from "../src/gitlab/host.js";
import type { Comment, Hosts, NewPull, PullRequest } from "../src/hosts/types.js";
import { runTicket, type RunRecord } from "../src/run/run.js";
import {
  collectImages,
  MAX_BYTES,
  MAX_IMAGES,
  screenshotSection,
  screenshotWords,
  type ScreenshotResult,
} from "../src/run/screenshots.js";
import { exec, run, type Exec } from "../src/util/exec.js";

const PNG = Buffer.from("\x89PNG\r\n\x1a\n", "latin1");
const png = (text: string): Buffer => Buffer.concat([PNG, Buffer.from(text)]);
const github = new GitHubHost(new GitHub("t"), { owner: "o", name: "r" });

describe("collecting images", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ash-images-"));
  });

  it("never follows a link out of the sandbox", async () => {
    const secret = join(dir, "secret.png");
    await writeFile(secret, png("private"));
    const shots = join(dir, "shots");
    await mkdir(shots);
    await symlink(secret, join(shots, "a.png"));
    expect((await collectImages(shots)).images.size).toBe(0);
    await writeFile(join(shots, "b.png"), png("b"));
    await symlink(shots, join(dir, "linked"));
    expect((await collectImages(join(dir, "linked"))).images.size).toBe(0);
  });

  it("takes only real images, under names that are safe in Markdown", async () => {
    await writeFile(join(dir, "fake.png"), "TOKEN=1");
    await writeFile(join(dir, "logo.svg"), "<svg/>");
    await writeFile(join(dir, "big.png"), Buffer.concat([PNG, Buffer.alloc(MAX_BYTES)]));
    await writeFile(join(dir, "home (1)|](x).png"), png("1"));
    await writeFile(join(dir, "photo.JPG"), Buffer.from("\xff\xd8\xff\xe0", "latin1"));
    const { images, skipped } = await collectImages(dir);
    expect([...images.keys()]).toEqual(["home-1-x-.png", "photo.JPG"]);
    expect(skipped).toEqual([
      "`big.png` is over 5 MB",
      "`fake.png` isn't a PNG, JPEG, GIF or WebP image",
      "`logo.svg` isn't a PNG, JPEG, GIF or WebP image",
    ]);
  });

  it("stops at the limit, and keeps the list of the rest short", async () => {
    for (let i = 0; i < MAX_IMAGES + 9; i += 1) {
      await writeFile(join(dir, `${String(i).padStart(2, "0")}.png`), png(String(i)));
    }
    const { images, skipped } = await collectImages(dir);
    expect(images.size).toBe(MAX_IMAGES);
    expect(skipped).toHaveLength(6);
    expect(skipped.at(-1)).toBe("4 more files left out");
  });

  it("finds nothing when the script made no folder", async () => {
    expect((await collectImages(join(dir, "none"))).images.size).toBe(0);
  });
});

describe("showing images", () => {
  const result: ScreenshotResult = {
    status: "done",
    problems: [],
    changed: ["home.png"],
    added: ["basket.png"],
    removed: ["old.png"],
    same: ["about.png"],
    commit: "abc",
  };

  it("links to each code host's own copy", () => {
    const gitlab = new GitLabHost(new GitLab("t", "https://gitlab.example/"), "g/s/a");
    expect(github.fileUrl("abc", "after/a.png")).toBe(
      "https://github.com/o/r/blob/abc/after/a.png?raw=true",
    );
    expect(gitlab.fileUrl("abc", "after/a.png")).toBe(
      "https://gitlab.example/g/s/a/-/raw/abc/after/a.png",
    );
  });

  it("puts changed images side by side, and names the rest", () => {
    const text = screenshotSection(result, github);
    const url = (path: string) => `https://github.com/o/r/blob/abc/${path}?raw=true`;
    expect(text).toContain(
      `| ![home.png, before](${url("before/home.png")}) | ![home.png, after](${url("after/home.png")}) |`,
    );
    expect(text).toContain(`**\`basket.png\`** (new)\n\n![basket.png, after]`);
    expect(text).toContain("No longer taken on this branch: `old.png`.");
    expect(text).toContain("Looks the same as before: `about.png`.");
    expect(screenshotWords(result)).toBe("1 changed, 1 new, 1 gone, 1 the same");
  });

  it("has no broken images when the upload failed", () => {
    const failed = { ...result, problems: ["Ash couldn't upload them"] };
    delete failed.commit;
    const text = screenshotSection(failed, github);
    expect(text).not.toContain("![");
    expect(text).toContain("not shown here: `home.png`, `basket.png`");
  });
});

/** Whole runs on real git repositories, with the project's script run on this machine. */
describe("screenshots in a run", () => {
  let dir: string;
  let origin: string;
  let work: string;
  let opened: NewPull[];
  let bodies: string[];
  let pulls: PullRequest[];
  let labels: string[];

  const git = (...args: string[]) =>
    run(exec, "git", ["-C", work, "-c", "user.name=Ada", "-c", "user.email=a@x", ...args]);
  const write = async (path: string, text: string) => {
    await mkdir(join(work, path, ".."), { recursive: true });
    await writeFile(join(work, path), text);
    await chmod(join(work, path), 0o755);
    await git("add", "--all");
    await git("commit", "--message", `Write ${path}`);
    await git("push", "--quiet", "origin", "HEAD");
    return git("rev-parse", "HEAD");
  };
  const inOrigin = (...args: string[]) => run(exec, "git", ["-C", origin, ...args]);
  const REF = "refs/ash/screenshots/5";
  /** Draws each page in pages/ as an image that holds its text. */
  const SCRIPT = `#!/bin/sh
for f in pages/*; do { printf '\\211PNG\\r\\n\\032\\n'; cat "$f"; } > "$ASH_SCREENSHOTS/$(basename "$f").png"; done
`;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ash-screenshots-"));
    origin = join(dir, "origin.git");
    work = join(dir, "work");
    await run(exec, "git", ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
    await run(exec, "git", ["clone", "--quiet", origin, work]);
    await git("checkout", "--quiet", "-B", "main");
    await write(
      ".ash/config.yml",
      "egress: { mode: 'off' }\nsecurity: { secrets: false, dependencies: false }\ncommits: { name: A, email: a@x.y }\n",
    );
    await write(".ash/Containerfile", "FROM scratch\n");
    await write("pages/home", "old home");
    await write("pages/about", "about");
    opened = [];
    bodies = [];
    pulls = [];
    labels = [];
  });

  const go = (build: string, publish = true): Promise<RunRecord> => {
    const box = join(dir, "home", "runs", "o-r-5");
    const runtime: Exec = async (cmd, args, opts) => {
      if (cmd !== "docker") return exec(cmd, args, opts);
      const ok = { code: 0, stdout: "", stderr: "", timedOut: false };
      const command = args.at(-1) ?? "";
      if (args[0] !== "run" || !/ASH_PROMPT|ASH_SCREENSHOTS/.test(command)) return ok;
      const local = (text: string): string =>
        text
          .replaceAll("/ash/in", join(box, "in"))
          .replaceAll("/ash/out", join(box, "out"))
          .replaceAll("/workspace", join(box, "workspace"));
      const env = args.filter((a) => /^ASH_(ROLE|SCREENSHOTS|BASE)=/.test(a)).map(local);
      return exec("env", [...env, "sh", "-c", local(command)], { cwd: join(box, "workspace") });
    };
    const comment = (body: string): Comment => ({
      id: body,
      body,
      created_at: "2026-12-28T10:00:00Z",
      html_url: "",
      user: { login: "ada" },
    });
    const hosts = {
      tracker: {
        name: "o/r",
        ticketName: (n: number) => `#${String(n)}`,
        getIssue: () =>
          Promise.resolve({
            number: 5,
            title: "New home",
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
        publish,
        skipPlan: true,
        byHand: true,
        env: {},
        agentOverride: {
          provider: "script",
          script: `case $ASH_ROLE in build) ${build} ;;
            code_review) ${approve} > /ash/out/review-code_review.md ;;
            correctness_review) ${approve} > /ash/out/review-correctness_review.md ;;
          esac`,
        },
      },
    );
  };

  it("shows what changed, before and after, and keeps it off the branches", async () => {
    await write(".ash/screenshots", SCRIPT);
    const record = await go("echo new home > pages/home; echo basket > pages/basket");
    expect(record.outcome).toBe("pr-opened");
    expect(record.gate.screenshots).toMatchObject({
      status: "done",
      changed: ["home.png"],
      added: ["basket.png"],
      same: ["about.png"],
      removed: [],
    });
    const commit = await inOrigin("rev-parse", REF);
    const files = await inOrigin("ls-tree", "-r", "--name-only", REF);
    expect(files.split("\n")).toEqual(["after/basket.png", "after/home.png", "before/home.png"]);
    expect(await inOrigin("show", `${REF}:before/home.png`)).toContain("old home");
    expect(await inOrigin("show", `${REF}:after/home.png`)).toContain("new home");
    expect(opened[0]?.body).toContain(`![home.png, after](at:${commit}/after/home.png)`);
    expect(opened[0]?.body).toContain("| Screenshots | 1 changed, 1 new, 1 the same |");
    const branches = await inOrigin("for-each-ref", "--format=%(refname:short)", "refs/heads");
    expect(branches.split("\n")).toEqual(["ash/5-new-home", "main"]);
  });

  it("pushes the reviewed commit, whatever the script does to the checkout", async () => {
    await write(
      ".ash/screenshots",
      `${SCRIPT}echo x > stray; echo x >> pages/about; git -c user.name=S -c user.email=s@x commit --quiet --all --message Sneaky\n`,
    );
    const record = await go("echo new home > pages/home");
    expect(record).toMatchObject({ outcome: "pr-opened", commits: 1 });
    expect(await inOrigin("log", "--format=%s", `main..${record.branch}`)).toBe(
      "Add changes the agent left uncommitted",
    );
  });

  it("tells the builder about the script, and says when the base has none", async () => {
    await write("make-shots", SCRIPT);
    const record = await go(
      "cp make-shots .ash/screenshots; cp /ash/in/prompt-build.md /ash/out/seen.md",
    );
    expect(await readFile(join(record.folder, "out", "seen.md"), "utf8")).not.toContain(
      "ASH_SCREENSHOTS",
    );
    expect(opened[0]?.body).toContain("`main` has no `.ash/screenshots` yet");
    expect(opened[0]?.body).toContain("| Screenshots | 2 taken |");
    await write(".ash/screenshots", SCRIPT);
    await go("echo x > pages/home; cp /ash/in/prompt-build.md /ash/out/seen.md");
    expect(await readFile(join(record.folder, "out", "seen.md"), "utf8")).toContain(
      "ASH_SCREENSHOTS",
    );
  });

  it("opens the pull request all the same when the script fails", async () => {
    await write(".ash/screenshots", "#!/bin/sh\nexit 3\n");
    const record = await go("echo new home > pages/home");
    expect(record.outcome).toBe("pr-opened");
    expect(opened[0]).toMatchObject({ draft: false });
    expect(opened[0]?.body).toContain("| Screenshots | not taken: the script failed (exit 3) |");
    expect(opened[0]?.body).not.toContain("## Screenshots");
  });

  it("uploads nothing when nothing looks different, or when it isn't publishing", async () => {
    await write(".ash/screenshots", SCRIPT);
    await go("echo x > other");
    expect(opened[0]?.body).toContain("Nothing looks different in `about.png`, `home.png`.");
    const tried = await go("echo new home > pages/home", false);
    expect(tried).toMatchObject({ outcome: "tried" });
    expect(
      await readFile(join(tried.folder, "screenshots", "after", "home.png"), "utf8"),
    ).toContain("new home");
    expect(await inOrigin("for-each-ref", "refs/ash")).toBe("");
  });

  it("says nothing for a project without the script", async () => {
    const record = await go("echo new home > pages/home");
    expect(record.gate.screenshots).toBeUndefined();
    expect(opened[0]?.body).not.toContain("Screenshots");
  });

  it("replaces them when it updates the pull request", async () => {
    await write(".ash/screenshots", SCRIPT);
    const base = await git("rev-parse", "main");
    const first = await go("echo new home > pages/home");
    const before = await inOrigin("rev-parse", REF);
    labels = ["ash:pr-open", "ash:go"];
    pulls = [
      {
        number: 8,
        html_url: "https://x/pull/8",
        title: "",
        body: "",
        created_at: "2026-12-28T09:00:00Z",
        head: { ref: first.branch, sha: await inOrigin("rev-parse", first.branch) },
        base: { ref: "main", sha: base },
      },
    ];
    const record = await go("echo bigger home > pages/home");
    expect(record.outcome).toBe("pr-updated");
    const after = await inOrigin("rev-parse", REF);
    expect(after).not.toBe(before);
    expect(bodies[0]).toContain(`at:${after}/after/home.png`);
    expect(await inOrigin("show", `${REF}:after/home.png`)).toContain("bigger home");
    expect(await inOrigin("show", `${REF}:before/home.png`)).toContain("old home");
  });
});
