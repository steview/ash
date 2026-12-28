import { mkdir, mkdtemp, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { commitId } from "../src/run/workspace.js";
import { exec, run } from "../src/util/exec.js";
import { readInside, readRegular, writeInside } from "../src/util/files.js";

describe("files in folders shared with containers", () => {
  let dir: string;
  let root: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ash-files-"));
    root = join(dir, "root");
    await mkdir(join(root, "sub"), { recursive: true });
    await writeFile(join(dir, "private"), "private");
    await writeFile(join(root, "sub", "a"), "a");
  });

  it("reads only regular files, up to a limit", async () => {
    await symlink(join(dir, "private"), join(root, "link"));
    await run(exec, "mkfifo", [join(root, "pipe")]);
    expect(await readRegular(join(root, "link"), 100)).toBeUndefined();
    expect(await readRegular(join(root, "pipe"), 100)).toBeUndefined();
    expect(await readRegular(join(root, "sub"), 100)).toBeUndefined();
    expect(await readRegular(join(root, "none"), 100)).toBeUndefined();
    expect(await readRegular(join(root, "sub", "a"), 0)).toBe("too big");
    expect(String(await readRegular(join(root, "sub", "a"), 1))).toBe("a");
  });

  it("follows links within a checkout, never out of it", async () => {
    await symlink("sub/a", join(root, "near"));
    await symlink(join(dir, "private"), join(root, "far"));
    await symlink(dir, join(root, "up"));
    expect(await readInside(root, "near")).toBe("a");
    expect(await readInside(root, "none/at/all")).toBeUndefined();
    await expect(readInside(root, "far")).rejects.toThrow("far is a link to somewhere outside");
    await expect(readInside(root, "up/private")).rejects.toThrow("outside");
    await expect(readInside(root, "../private")).rejects.toThrow("outside");
  });

  it("writes in place of a link, and never through a linked folder", async () => {
    await symlink(join(dir, "private"), join(root, "sub", "link"));
    await writeInside(root, "sub/link", "mine");
    expect(await readFile(join(root, "sub", "link"), "utf8")).toBe("mine");
    await writeInside(root, "new/deep/file", "x");
    expect((await stat(join(root, "new", "deep", "file"))).isFile()).toBe(true);
    await symlink(dir, join(root, "up"));
    await expect(writeInside(root, "up/private", "x")).rejects.toThrow("not a real folder");
    await expect(writeInside(root, "../private", "x")).rejects.toThrow("won't write");
    await expect(writeInside(root, ".git/config", "x")).rejects.toThrow("won't write");
    expect(await readFile(join(dir, "private"), "utf8")).toBe("private");
  });

  it("takes only full commit ids", () => {
    expect(commitId("a".repeat(40))).toBe("a".repeat(40));
    for (const bad of ["", "HEAD", "--hard", "a".repeat(39), `${"a".repeat(40)}\n`])
      expect(() => commitId(bad)).toThrow("Expected a commit id");
  });
});
