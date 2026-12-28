# Security gate

Before Ash pushes a branch, it scans the change on the machine that runs it. Each scanner runs in its own container, on a copy of the commits, and the results go in the pull request's gate table.

**Secrets.** [Betterleaks](https://github.com/betterleaks/betterleaks) reads every commit the change adds, commit messages included, with no network access.

- **A sure match**, such as a provider's token or a private key, goes back to the builder to take out. Ash then combines the commits into one, so the secret isn't left in the history. If it's still there after the last fix round, **Ash doesn't push the branch**, and says on the ticket which file and line to look at. It never repeats the value.
- **A possible match**, such as a password in a local database's settings, goes to the code reviewer to judge, and is listed in the pull request for you to check. It doesn't stop the push.
- **A secret that's already on the pull request's branch** can't be taken back. Ash still pushes the fix, but the gate isn't met, and the pull request says to replace the secret.
- If the scan can't run, Ash doesn't push.

**Dependencies.** [OSV-Scanner](https://google.github.io/osv-scanner/) reads the lockfiles and manifests of most stacks, and looks each package up in the [OSV](https://osv.dev) database. Ash compares the branch with its base, so only vulnerabilities the change adds count. The builder is asked to fix those scored high or above, those with no score, and known malware. Lesser ones are listed. If any that must be fixed is left, the pull request is a draft. Package names and versions, private ones included, are sent to `api.osv.dev`; code isn't.

Both are on for every project. To change that, in `.ash/config.yml`:

```yaml
security:
  secrets: true
  dependencies: true
  severity: high # or low, medium, critical
```

To settle a false alarm or accept a risk, use the scanners' own files at the root of the base branch: `.betterleaksignore` (a fingerprint per line, from the run folder's `run.json`), `.betterleaks.toml` and `osv-scanner.toml`. Ash reads them only from the base, and ignores "allow" comments in the code, so a change can't excuse itself.

Limits: a Maven or Gradle project without a lockfile has only its direct dependencies checked. With `sandbox: claude-cloud`, sessions push their work to a temporary branch before Ash can scan it, and Ash scans only if the machine running it has Docker; otherwise the pull request says the scans didn't run.
