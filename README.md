# Ash

Ash is a stack-agnostic software factory that turns tickets into reviewed pull requests. You write a ticket. Ash plans it, builds it in an isolated container, checks and reviews the result, and opens a pull request for you to merge.

It works with any language or framework, because your project says what "healthy" means. The tracker, code host, coding agent and sandbox can each be swapped, and each has a working default.

**Status:** early. Ash is being built against a rehearsal sandbox before it works on real projects.

## Contents

- [What it does](#what-it-does)
- [Getting started](#getting-started)
- [Commands](#commands)
- [What it works with](#what-it-works-with)
- [Documentation](#documentation)
- [Development](#development)
- [Credits and licence](#credits-and-licence)

## What it does

1. **Plans.** Ash reads the ticket and the code, and posts a plan on the ticket. You reply with any changes, then approve it with a label.
2. **Builds.** A coding agent works test first in a sandbox that has only the ticket's checkout, its services and a filtered network.
3. **Checks.** Ash runs your project's own checks, and scans for secrets and vulnerable dependencies.
4. **Reviews.** Two more agents read the change: one for code quality, one for whether it does what the ticket asks. The builder fixes what they find.
5. **Opens a pull request.** It holds the summary, the plan, the check results and both reviews. Comment on it as you would for a person, and Ash works through the comments. If the project's own CI fails, Ash fixes that too.

An agent that isn't sure stops and asks on the ticket instead of guessing. Nothing merges without you.

## Getting started

You need [Node](https://nodejs.org) 22.13 or later, git, and Docker or Podman, unless agents run [somewhere else](docs/daytona.md).

```sh
npm install --global @steview/ash
cd your-project
ash init
```

`ash init` asks how Ash should work in this project, suggesting an answer to each question. It writes the settings to a `.ash/` folder, then lists what is left to do, including any missing secrets and where to keep them. Follow that list, then try one ticket:

```sh
ash run owner/name#12
```

Ash posts a plan on the ticket. Read it, add the `ash:go` label to approve it, and run the same command again to get a pull request.

To leave Ash running, so that it picks up every ticket labelled `ash:go` by itself:

```sh
ash serve --repo owner/name
```

[Setting up a project](docs/setup.md) and [Running a ticket](docs/running-a-ticket.md) go through each step.

## Commands

Run `ash help` to see everything Ash can do, and `ash help <command>` for a command's options and examples.

## What it works with

| Part         | Default       | Also                                                                                                                        |
| ------------ | ------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Tickets      | GitHub Issues | [GitLab issues, Linear, Jira, Azure Boards](docs/trackers-and-code-hosts.md)                                                |
| Code         | GitHub        | [GitLab, Bitbucket, Azure Repos](docs/trackers-and-code-hosts.md)                                                           |
| Coding agent | Claude Code   | [OpenCode, with hosted models or your own model server](docs/coding-agents.md)                                              |
| Sandbox      | Docker        | [Podman](docs/sandbox-and-network.md#runtimes), [Daytona](docs/daytona.md), [Claude cloud sessions](docs/cloud-sessions.md) |

## Documentation

**[All the documentation](docs/README.md)** is in the `docs` folder. The pages people need most:

- [Planning a feature](docs/planning-a-feature.md): split a brief into tickets, across as many repositories as it needs
- [Configuration](docs/configuration.md): the `.ash/` folder, sharing settings between projects, who commits are from, and notifications
- [The control plane](docs/control-plane.md): `ash serve`, the usage guard and the status page
- [Project boards](docs/project-boards.md): keep a GitHub Project up to date with your tickets
- [Security gate](docs/security-gate.md), [sandbox and network](docs/sandbox-and-network.md), and [who Ash listens to](docs/who-ash-listens-to.md): how Ash stays safe
- [Learning from reviews](docs/learning-from-reviews.md): turn your corrections into rules Ash follows

## Development

Ash is written in TypeScript on Node. [Developing Ash](docs/development.md) covers the checks, the rehearsal sandbox and releasing.

## Credits and licence

Ash is inspired by [Bishop](https://github.com/andypike/bishop), Andy Pike's ticket-driven workflow for Claude Code. Ash is a separate project and contains no code or text from Bishop.

[Apache 2.0](LICENSE).
