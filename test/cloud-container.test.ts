import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ResultsBranch, startCommand, waitForStep } from "../src/cloud/cloud.js";
import {
  baseImages,
  buildableInCloud,
  containerScript,
  setupScript,
  usesContext,
} from "../src/cloud/container.js";
import { setupScriptFor } from "../src/cloud/setup-script.js";
import { parseConfig } from "../src/project/config.js";
import { parseServices } from "../src/project/services.js";
import { exec, run } from "../src/util/exec.js";

describe("the images a Containerfile builds on", () => {
  it("finds each one from elsewhere, once, and leaves out its own stages", () => {
    expect(
      baseImages(
        "# FROM no:1\nFROM --platform=linux/amd64 rust:1 AS Build\nFROM build AS b2\nfrom rust:1\nFROM scratch\nCOPY --from=build /x /x\n",
      ),
    ).toEqual(["rust:1"]);
  });

  it("fills in the defaults of the arguments above the first FROM", () => {
    expect(
      baseImages(
        'ARG V=22 OS="trixie"\nARG FULL=node:${V}\nFROM ${FULL}-$OS\nARG V=23\nFROM python:${V}-${NOPE:-slim}\n',
      ),
    ).toEqual(["node:22-trixie", "python:22-slim"]);
  });

  it("knows which builds take files from their folder", () => {
    expect(usesContext("FROM a\nCOPY x /x\n")).toBe(true);
    expect(usesContext("FROM a\nadd x /x\n")).toBe(true);
    expect(usesContext("FROM a\nRUN --mount=type=bind,target=/x ls\n")).toBe(true);
    expect(usesContext("FROM a\nCOPY --from=b x /x\nRUN echo COPY\n")).toBe(false);
  });

  it("refuses a shared file that copies from its folder, which sessions don't get", () => {
    const refuse = (containerfile: string) => () => {
      buildableInCloud({ containerfile }, "~/suite/Containerfile");
    };
    expect(refuse("FROM a\nCOPY x /x\n")).toThrow("~/suite/Containerfile is shared");
    expect(refuse("FROM a\n")).not.toThrow();
  });
});

/**
 * Stands in for Docker: writes down what it was asked, and runs what should
 * run in a container on this machine instead.
 */
const FAKE_DOCKER = `#!/usr/bin/env bash
echo "$*" >> "$FAKE/calls"
case "$1" in
  info) exit 0 ;;
  image) exit 1 ;;
  build) if [ -e "$FAKE/no-build" ]; then echo "error: no such package"; exit 1; fi ;;
  inspect) [ -e "$FAKE/running" ] && echo true ;;
  run) case "$*" in *"--name ash-project"*) touch "$FAKE/running" ;; esac ;;
  exec)
    # What Ash sets up as the container's root has no place on this machine.
    case "$*" in *"--user root"*) exit 0 ;; esac
    shift
    while [ "$1" != ash-project ]; do
      case "$1" in ash-service-*) exit 0 ;; --env) export "$2"; shift ;; esac
      shift
    done
    shift
    IN_CONTAINER=yes exec "$@" ;;
esac
`;

const SOURCE = { containerfile: "FROM node:22\nCOPY tool /tool\n", context: ".ash" };

/** A session that starts, does nothing, and finishes. */
async function session(prepare: (fake: string) => Promise<void> = () => Promise.resolve()) {
  const root = await mkdtemp(join(tmpdir(), "ash-cloud-container-"));
  const git = (dir: string, ...args: string[]): Promise<string> =>
    run(exec, "git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
  const forge = join(root, "forge.git");
  const seed = join(root, "seed");
  const bin = join(root, "bin");
  const fake = join(root, "fake");
  await mkdir(bin);
  await mkdir(fake);
  await run(exec, "git", ["init", "--quiet", "--bare", "--initial-branch=main", forge]);
  await run(exec, "git", ["init", "--quiet", "--initial-branch=main", seed]);
  await mkdir(join(seed, ".ash"));
  await writeFile(
    join(seed, ".ash", "check"),
    '#!/bin/sh\necho "in container: $IN_CONTAINER, role $ASH_ROLE, base $ASH_BASE"\n',
  );
  await chmod(join(seed, ".ash", "check"), 0o755);
  await writeFile(join(seed, ".ash", "tool"), "a tool\n");
  await writeFile(join(seed, ".ash", "cloud-start"), 'touch "$FAKE/cloud-started"\n');
  await git(seed, "add", ".");
  await git(seed, "commit", "--quiet", "-m", "start");
  await git(seed, "push", "--quiet", forge, "main", "main:claude/ash-work/r");
  const base = await git(seed, "rev-parse", "HEAD");

  const results = new ResultsBranch(exec, join(root, "results"), "claude/ash-results/r");
  await results.create(forge);
  await results.addStep("1-build", {
    "prompt.md": "Go.",
    "container.sh": containerScript({
      source: SOURCE,
      base,
      services: parseServices(
        "db: { image: 'pg:1', env: { PASSWORD: \"it's $HOME\" }, ready: 'true', worker_env: { DB: here } }",
      ),
      config: parseConfig("env: { MODE: 'a b' }\ncaches: [/cache]"),
      ticket: "o/r#1",
    }),
    branch: "claude/ash-work/r",
    base,
    check: ".ash/check",
    check_minutes: "1",
    mutation: "",
    mutation_minutes: "1",
    builder: "",
    run_checks: "",
  });

  await writeFile(join(bin, "docker"), FAKE_DOCKER);
  // Tests don't run as root, and nothing here needs another owner.
  await writeFile(join(bin, "chown"), "#!/bin/sh\n");
  for (const f of ["docker", "chown"]) await chmod(join(bin, f), 0o755);
  await prepare(fake);
  const clone = join(root, "clone");
  await run(exec, "git", ["clone", "--quiet", forge, clone]);
  const env = {
    ...process.env,
    FAKE: fake,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    ASH_DIR: join(root, "ash"),
    ASH_WORKSPACE: join(root, "workspace"),
    GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
  };
  const bash = (script: string) => exec("bash", ["-c", script], { cwd: clone, env });
  // A file of its own, because test files run at once and share /tmp.
  const command = startCommand(results.branch, "1-build");
  const started = await bash(command.replaceAll("/tmp/", `${root}/`));
  return {
    started,
    fake,
    bash,
    results,
    root,
    calls: () => readFile(join(fake, "calls"), "utf8"),
  };
}

describe("a cloud session with the project's container", () => {
  it("builds the image, starts the services and runs the checks inside", async () => {
    const s = await session();
    expect(s.started.stdout).toContain("Now follow /ash/in/prompt.md");
    const calls = await s.calls();
    expect(calls).toMatch(/^build --tag ash-stack .*--build-context node:22=docker-image:/m);
    expect(calls).toMatch(/^run .*--network-alias db --env PASSWORD=it's \$HOME pg:1$/m);
    expect(calls).toMatch(/^run .*--name ash-project .*--env DB=here --env MODE=a b /m);
    expect(calls).toMatch(/^exec --user root ash-project .*\/cache$/m);
    // Its services come from the project's own files instead.
    expect(await exec("test", ["-e", join(s.fake, "cloud-started")])).toMatchObject({ code: 1 });

    expect((await s.bash("bash $ASH_DIR/finish.sh")).code).toBe(0);
    const result = await waitForStep(s.results, "1-build", { timeoutMs: 0 });
    expect(result?.failed).toBeUndefined();
    expect(result?.checks).toMatchObject([{ label: "check", code: 0 }]);
    expect(result?.checks[0]?.output).toMatch(/^in container: yes, role check, base [0-9a-f]{40}/);
  });

  it("runs the agent's commands inside, in the folder it is in, with their exit code", async () => {
    const s = await session();
    expect(s.started.stdout).toContain("Now follow");
    const r = await s.bash(
      `mkdir sub && cd sub && $ASH_DIR/run sh -c 'echo "$1"; exit 7' sh "a  b"`,
    );
    expect(r).toMatchObject({ code: 7, stdout: "a  b\n" });
    expect(await s.calls()).toMatch(/^exec --interactive --workdir \/workspace\/sub ash-project/m);
    expect((await s.bash("$ASH_DIR/run")).code).toBe(2);
  });

  it("starts the container again if the session's machine lost it", async () => {
    const s = await session();
    expect((await s.bash("rm $FAKE/running; $ASH_DIR/run true")).code).toBe(0);
    expect((await s.calls()).match(/^run .*--name ash-project/gm)).toHaveLength(2);
  });

  it("says why when the image doesn't build, and checks nothing with other tools", async () => {
    const s = await session((fake) => writeFile(join(fake, "no-build"), ""));
    expect(s.started.code).toBe(0);
    expect(s.started.stdout).toContain("the project's container didn't start");
    expect(s.started.stdout).not.toContain("Now follow");
    const result = await waitForStep(s.results, "1-build", { timeoutMs: 0 });
    expect(result?.failed).toMatch(/couldn't be fetched|didn't build/);
    expect(result?.failed).toContain("error: no such package");
    expect(result?.checks).toEqual([]);
    // The routine's prompt has the session run the last command all the same.
    expect((await s.bash("bash $ASH_DIR/finish.sh")).stdout).toContain("already sent back");
  });
});

describe("the cloud environment's setup script", () => {
  it("never stops a session from starting", async () => {
    const root = await mkdtemp(join(tmpdir(), "ash-setup-script-"));
    await mkdir(join(root, "bin"));
    await writeFile(
      join(root, "bin", "docker"),
      '#!/bin/sh\n[ "$1" = info ] || { echo "$1 failed"; exit 1; }\n',
    );
    await chmod(join(root, "bin", "docker"), 0o755);
    const script = setupScript({ source: { containerfile: "FROM a\n" }, services: [] });
    const r = await exec("bash", ["-c", script], {
      cwd: root,
      env: { ...process.env, HOME: root, PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}` },
    });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Each session will build it");
  });

  it("is made from the project's own files, once it uses the container", async () => {
    const root = await mkdtemp(join(tmpdir(), "ash-setup-script-"));
    await mkdir(join(root, ".ash"));
    await writeFile(join(root, ".ash", "Containerfile"), "FROM node:22\n");
    await writeFile(join(root, ".ash", "services.yml"), "db: { image: 'pg:1' }\n");
    await expect(setupScriptFor(root)).rejects.toThrow("container: true");
    await writeFile(join(root, ".ash", "config.yml"), "cloud: { container: true }\n");
    const script = await setupScriptFor(root);
    expect(script).toContain("for base in 'node:22'");
    expect(script).toContain("for i in 'pg:1'");
  });
});
