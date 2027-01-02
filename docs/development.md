# Developing Ash

`pnpm install` sets up a checkout of this repository, and `pnpm ash` runs Ash from it: `pnpm ash run owner/name#12` does what `ash run owner/name#12` does with the npm package.

`pnpm check` runs type checking, ESLint, Prettier and the tests. CI runs the same on every pull request.

`test/crash.test.ts` kills Ash in the middle of each phase, starts it again and compares what people would see. After a change to the workflow, have it do that before and after everything Ash does, which takes a few minutes: `ASH_TEST_EVERY_CRASH=1 pnpm vitest run test/crash.test.ts`.

## The rehearsal sandbox

Ash rehearses on [`steview/ash-sandbox`](https://github.com/steview/ash-sandbox). Each folder in [`sandbox/`](../sandbox) is a scenario: a small project, with an epic and its tickets.

| Scenario | The project                                                                                        |
| -------- | -------------------------------------------------------------------------------------------------- |
| `pantry` | An API in Rust and Axum, with a Postgres database. Its code is the sandbox's `baseline` tag        |
| `tab`    | A web page in React, in a pnpm workspace with two packages. Its code is in the scenario's `files/` |
| `shelf`  | A service in Python and FastAPI, with a Postgres database. Its code is in `files/` too             |

`ash sandbox reset sandbox/tab/scenario.yml` puts the sandbox at the start of that scenario: it closes pull requests and issues, makes `main` the scenario's code, deletes every other branch, recreates the epic and tickets with their links, draws the tree, then checks the result. So the sandbox holds one scenario at a time.

It only runs on a repository with the `ash-sandbox` topic, and only with `--yes`. `--tickets-only` recreates the issues and leaves the code alone.

`test/rehearsal.test.ts` does a rehearsal without GitHub or a coding agent. It removes the `.ash` folder from `tab` and `shelf`, checks that `ash init` writes the same one again, and takes three tickets of each through the gate in real containers: one that goes well, one that needs a fix round and one that has a question first. A script takes the agent's place, and applies the patches in the scenario's `stand-in/`. CI runs it. To run it yourself, with Docker: `ASH_TEST_REAL_DOCKER=1 pnpm vitest run test/rehearsal.test.ts`. What it can't show is how a real agent does, so rehearse on the sandbox after a change to the prompts.

When you change a scenario's files, its patches have to apply still.

## Releasing

Set `version` in `package.json`, merge, then push a matching tag such as `v0.1.0`. The release workflow checks, builds and stages `@steview/ash` on npm. Nobody can install a staged version until an owner approves it with two-factor sign-in, in one of two ways:

- On npmjs.com, in your account settings, open Staged Packages and approve the version.
- In a terminal signed in to npm, with npm 11.15.0 or later, run `npm stage list @steview/ash` to find the stage id, then `npm stage approve <stage-id>`.

`npm stage download <stage-id>` fetches the package first, if you want to look inside. To turn a version down, run `npm stage reject <stage-id>` and cancel the workflow run.

The workflow signs in with npm trusted publishing, so no npm token is stored anywhere. Set it up once on npmjs.com, under the package's settings: a trusted publisher for GitHub Actions, repository `steview/ash`, workflow `release.yml`. Under its allowed actions, leave `npm publish` off, so that npm itself refuses a release that skips approval.

The workflow waits up to five hours for the approval, then builds `Containerfile` and pushes `ghcr.io/steview/ash:<version>` and `:latest` with its own token. If you approve later than that, re-run the failed `image` job. The image runs the control plane against the host's Docker. Workers are the host's containers, so Ash's folder must have the same path inside and out: `docker run -v /var/run/docker.sock:/var/run/docker.sock -v /srv/ash:/srv/ash -e ASH_HOME=/srv/ash ghcr.io/steview/ash serve --repo owner/name`.
