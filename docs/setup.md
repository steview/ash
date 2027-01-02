# Setting up a project

```sh
npm install --global @steview/ash   # needs Node 22.13 or later
cd your-project
ash init                            # asks how Ash should work here, and sets it up
```

`ash init` asks where the project's code and tickets live, whether it shares settings or a Dockerfile with other projects, which command checks it, where agents run, which agent does the work, whether you approve plans first, who commits are from and how branches and pull requests are named. It suggests an answer to each from what it finds. You see the settings before anything is written. It then writes the `.ash/` folder, offers to add Ash's labels to your tracker, runs the checks `ash doctor` makes, and lists what is left to do, including which secrets are missing and where to put them.

**Answer with options instead.** Each question has an option, and one that is given isn't asked. `--yes` asks nothing at all: it takes the options you give, and the defaults for the rest. So does running it without a terminal, as in a script.

```sh
ash init --sandbox podman --no-plan-review        # asks everything else
ash init --yes                                    # all defaults, no questions
ash init --yes --repo owner/name --check "make test" --commit-name "Your Name" --commit-email you@example.com
```

| Option                                            | What it answers                                                                                                                       | Default                                  |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `--repo <project>`                                | [Where code and tickets live](trackers-and-code-hosts.md)                                                                             | the `origin` remote, with its own issues |
| `--base <branch>`                                 | The branch Ash works from                                                                                                             | the remote's default branch, else `main` |
| `--config <path>`                                 | A [config several projects share](configuration.md#sharing-settings-between-projects), outside the project. Made if it isn't there    | the project's own `.ash/config.yml`      |
| `--containerfile <path>`                          | The Dockerfile for the containers agents work in, inside the project or shared. Made if it isn't there                                | `.ash/Containerfile`                     |
| `--check <command>`                               | What says the project is healthy                                                                                                      | the usual one for the stack              |
| `--base-image <image>`                            | The image a new Containerfile starts from                                                                                             | the usual one for the stack              |
| `--sandbox docker\|podman\|daytona\|claude-cloud` | Where agents run. `--routine <id>` and `--routine-token-env <name>` go with [`claude-cloud`](cloud-sessions.md)                       | `docker`                                 |
| `--agent claude-code\|opencode`                   | The [coding agent](coding-agents.md). `--model <model>` names its model; `--endpoint <url>` and `--context <tokens>`, your own server | `claude-code`                            |
| `--plan-review`, `--no-plan-review`               | Whether a person approves plans                                                                                                       | they do                                  |
| `--commit-name <name>`, `--commit-email <email>`  | Who commits are from                                                                                                                  | this machine's git settings              |
| `--credit-agent`, `--no-credit-agent`             | Whether the agent may credit itself in commits                                                                                        | it may                                   |
| `--branch-name <template>`                        | How to name [branches](pull-requests.md)                                                                                              | `ash/{key}-{slug}`                       |
| `--pull-title <template>`                         | How to title [pull requests](pull-requests.md)                                                                                        | `({ticket}) {title}`                     |
| `--labels`, `--no-labels`                         | Whether to add Ash's labels to the tracker                                                                                            | with `--yes`, only if `--repo` is given  |

**Run it again to change something.** The current settings are then the suggested answers, and it changes only those you answer differently, keeping the file's comments. It never overwrites `.ash/check`, a Containerfile or a shared config.

**What it suggests for the check and the image comes from the files at the root.**

| Stack  | The check                                                                                                                                                                                              | The image's version                  |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------ |
| Node   | Your `check` script, or else those of `lint`, `typecheck`, `build` and `test` that `package.json` has. If nothing at the root of a pnpm or npm workspace runs the tests, it runs those of each package | `.nvmrc`, `.node-version` or else 22 |
| Python | `uv run pytest` with a `uv.lock`, or else pytest after installing with pip, with the project's `dev` or `test` dependencies                                                                            | `.python-version` or else 3.13       |
| Go     | `go vet` and `go test`                                                                                                                                                                                 | 1.24                                 |
| Rust   | `cargo fmt`, Clippy and `cargo test`                                                                                                                                                                   | the latest                           |
| Ruby   | RSpec or `rake test`                                                                                                                                                                                   | 3.4                                  |

If the stacks are in folders below the root, it says which it found where, and leaves the check for you to write. It also names what a compose file starts, because you have to [list what the check needs](configuration.md#databases-and-other-services) yourself.

**Secrets are never asked for, and no option takes one.** Ash reads them from its environment. `ash init` names the ones that are missing, and says how to get each and where to keep it: `~/.ash/secrets.env`, outside the project, which you load with `. ~/.ash/secrets.env` in each terminal that runs Ash. When it asks questions, it makes that file for you, readable only by you. It never opens one that is there.

## Checking the set-up

`ash doctor --repo owner/name` checks Node, git, Docker, the GitHub token and its access (or that a GitLab, Bitbucket, Linear or Jira project can be read with its token, or a folder of tickets read and changed), the labels, the agent's credentials (by name only) and the `.ash/` folder, says how to fix each problem, and prints every setting in effect. It changes nothing.
