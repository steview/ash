# Developing Ash

`pnpm install` sets up a checkout of this repository, and `pnpm ash` runs Ash from it: `pnpm ash run owner/name#12` does what `ash run owner/name#12` does with the npm package.

`pnpm check` runs type checking, ESLint, Prettier and the tests. CI runs the same on every pull request.

## The rehearsal sandbox

[`sandbox/pantry/scenario.yml`](../sandbox/pantry/scenario.yml) describes an epic and its tickets for [`steview/ash-sandbox`](https://github.com/steview/ash-sandbox), a rehearsal repository with a small Rust and Axum API. `ash sandbox reset` puts that repository back to its start: it closes pull requests and issues, resets `main` to the `baseline` tag, deletes every other branch, recreates the epic and tickets with their links, draws the tree, then checks the result.

It only runs on a repository with the `ash-sandbox` topic, and only with `--yes`. `--tickets-only` recreates the issues and leaves the code alone.

## Releasing

Set `version` in `package.json`, merge, then push a matching tag such as `v0.1.0`. The release workflow checks, builds and publishes `@steview/ash` to npm with npm trusted publishing, so no npm token is stored anywhere. Set it up once on npmjs.com, under the package's settings: a trusted publisher for GitHub Actions, repository `steview/ash`, workflow `release.yml`. npm only offers that for a package that exists, so the very first version is published by hand with `npm publish --access public`.

The workflow then builds `Containerfile` and pushes `ghcr.io/steview/ash:<version>` and `:latest` with its own token. The image runs the control plane against the host's Docker. Workers are the host's containers, so Ash's folder must have the same path inside and out: `docker run -v /var/run/docker.sock:/var/run/docker.sock -v /srv/ash:/srv/ash -e ASH_HOME=/srv/ash ghcr.io/steview/ash serve --repo owner/name`.
