import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { DEPENDENCIES_IMAGE, SECRETS_IMAGE } from "../src/security/scan.js";
import { exec, run, type ExecResult } from "../src/util/exec.js";

const result = (stdout: string, code = 0): ExecResult => ({
  code,
  stdout,
  stderr: "",
  timedOut: false,
});

/**
 * Stands in for both scanners' containers, reading the same mounted folder
 * and answering in their formats. `SECRET-x` is a certain secret, `MAYBE-x` a
 * possible one, and a line `bad 1.0 CVE-1 9.8` in `deps.lock` a vulnerability.
 */
export async function fakeScanner(args: readonly string[]): Promise<ExecResult | undefined> {
  if (args[0] !== "run") return undefined;
  const mount = args.find((a) => a.includes("target=/scan")) ?? "";
  const dir = /source=([^,]+)/.exec(mount)?.[1] ?? "";
  if (args.includes(SECRETS_IMAGE)) {
    const setting = (flag: string): Promise<string> =>
      args.includes(flag)
        ? readFile((args[args.indexOf(flag) + 1] ?? "").replace("/scan", dir), "utf8")
        : Promise.resolve("");
    const ignored = await setting("--ignore-file");
    const findings: object[] = [];
    for (const sha of (await setting("--commit-list-file")).split("\n").filter(Boolean)) {
      const git = ["-c", "safe.directory=*", "-C", join(dir, "repo.git"), "show", "--unified=0"];
      const text = await run(exec, "git", [...git, "--format=%B", sha]);
      let path: string | undefined;
      for (const line of text.split("\n")) {
        if (line.startsWith("+++ ")) path = line.slice(6);
        const value = /(?:SECRET|MAYBE)-\w+/.exec(line)?.[0];
        if (!value || line.startsWith("-") || ignored.includes(`hash-${value}`)) continue;
        findings.push({
          rule_id: "test",
          description: "A test secret",
          confidence: value.startsWith("SECRET") ? "high" : "low",
          match: { fingerprint: `hash-${value}` },
          attributes: path ? {} : { resource: "git.commit_message" },
          location: path ? { path, start_line: 1 } : {},
        });
      }
    }
    return result(JSON.stringify({ findings, scan: { state: "complete" } }));
  }
  if (args.includes(DEPENDENCIES_IMAGE)) {
    const root = args.at(-1) ?? "";
    const files = await readdir(root.replace("/scan", dir));
    if (!files.includes("deps.lock")) return result("", 128);
    const text = await readFile(join(root.replace("/scan", dir), "deps.lock"), "utf8");
    const packages = text
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [name = "", version = "", id = "", score = ""] = line.split(" ");
        return {
          package: { name, version, ecosystem: "test" },
          groups: [{ ids: [id], max_severity: score }],
        };
      });
    const results = [{ source: { path: `${root}/deps.lock` }, packages }];
    return result(JSON.stringify({ results }), packages.length ? 1 : 0);
  }
  return undefined;
}
