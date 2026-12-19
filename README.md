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
pnpm ash run owner/repo#30              # work one ticket in a container and open a PR
pnpm ash run owner/repo#30 --no-pr      # same, but leave the branch on this machine
```

Ash finds a GitHub token in `GITHUB_TOKEN`, then `GH_TOKEN`, then `gh auth token`.

### Running a ticket

`ash run` works one ticket from start to pull request:

1. Fetches a mirror of the repository into `~/.ash/mirrors`, clones it into the run folder (`~/.ash/runs/<owner>-<repo>-<number>`) and creates the branch `ash/<number>-<title>`.
2. Builds the project's stack image from `.ash/Containerfile`, then a worker image on top with the coding agent and a non-root user. Both are cached by content.
3. Starts the services in `.ash/services.yml` (Postgres, for example) on a private network.
4. Runs the agent in the worker with the ticket and the prompt in `prompts/work-ticket.md`. The agent has no GitHub access.
5. Runs the project's check (`.ash/check` by default) in a fresh worker.
6. Pushes the branch and opens a pull request that closes the ticket, as a draft if the check failed.

A project's `.ash/` folder holds `Containerfile`, `check`, and optionally `services.yml` and `config.yml`, which only lists what differs from the defaults. See [steview/ash-sandbox](https://github.com/steview/ash-sandbox/tree/main/.ash) for an example.

Claude Code signs in with `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`, for your own subscription) or `ANTHROPIC_API_KEY`. Credentials are passed to the container by name, never on a command line. On networks whose proxy inspects TLS, set `ASH_EXTRA_CA_CERT` to the proxy's certificate file.

### Dependency trees

Work is organised as epics with sub-issues, linked by GitHub's "blocked by" relationships. `ash tree` shows the tickets in rounds, each ticket's status, the longest chain, and the most agents that can work at once (the widest set of tickets where none depends on another). With `--update` it writes a Mermaid diagram into the epic's description between `<!-- ash:tree:start -->` and `<!-- ash:tree:end -->`, which GitHub draws in place.

### The sandbox

[`sandbox/pantry/scenario.yml`](sandbox/pantry/scenario.yml) describes an epic and its tickets for [steview/ash-sandbox](https://github.com/steview/ash-sandbox), a small Rust and Axum API. `ash sandbox reset` puts that repository back to its start: it closes pull requests and issues, resets `main` to the `baseline` tag, deletes every other branch, recreates the epic and tickets with their links, draws the tree, then checks the result.

It only runs on a repository with the `ash-sandbox` topic, and only with `--yes`. `--tickets-only` recreates the issues and leaves the code alone.

## Development

`pnpm check` runs type checking, ESLint, Prettier and the tests. CI runs the same on every pull request.

## Licence

[Apache 2.0](LICENSE).
