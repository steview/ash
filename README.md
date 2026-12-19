# Ash

Ash is a stack-agnostic software factory that turns tickets into reviewed pull requests. Agents run in isolated containers, coordinated by a control plane. The tracker, code host, container runtime and LLM are all swappable, with strong defaults over configuration. Built in TypeScript on Node.

Ash is inspired by [Bishop](https://github.com/andypike/bishop), Andy Pike's ticket-driven workflow for Claude Code. Ash is a separate project and contains no code or text from Bishop.

**Status:** early. Ash is being built against a rehearsal sandbox before it works on real projects.

## Commands

```sh
pnpm install
pnpm ash tree owner/repo#12             # an epic's dependency tree, from GitHub
pnpm ash tree owner/repo#12 --update    # ...and redraw it in the epic's description
pnpm ash tree --file sandbox/pantry/scenario.yml --mermaid
pnpm ash sandbox reset sandbox/pantry/scenario.yml --yes
```

Ash finds a GitHub token in `GITHUB_TOKEN`, then `GH_TOKEN`, then `gh auth token`.

### Dependency trees

Work is organised as epics with sub-issues, linked by GitHub's "blocked by" relationships. `ash tree` shows the tickets in rounds, each ticket's status, the longest chain, and the most agents that can work at once (the widest set of tickets where none depends on another). With `--update` it writes a Mermaid diagram into the epic's description between `<!-- ash:tree:start -->` and `<!-- ash:tree:end -->`, which GitHub draws in place.

### The sandbox

[`sandbox/pantry/scenario.yml`](sandbox/pantry/scenario.yml) describes an epic and its tickets for [steview/ash-sandbox](https://github.com/steview/ash-sandbox), a small Rust and Axum API. `ash sandbox reset` puts that repository back to its start: it closes pull requests and issues, resets `main` to the `baseline` tag, deletes every other branch, recreates the epic and tickets with their links, draws the tree, then checks the result.

It only runs on a repository with the `ash-sandbox` topic, and only with `--yes`. `--tickets-only` recreates the issues and leaves the code alone.

## Development

`pnpm check` runs type checking, ESLint, Prettier and the tests. CI runs the same on every pull request.

## Licence

[Apache 2.0](LICENSE).
