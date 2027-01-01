# Claude cloud sessions

With `sandbox: claude-cloud`, each agent runs as a Claude Code cloud session on your subscription, not in a container on this machine. Ash fires a [routine](https://code.claude.com/docs/en/routines) through its API trigger once per step: planner, builder, each reviewer, each fix round. Ash still decides what runs, writes every comment and label, and opens the pull request, so a ticket's history reads the same either way. The machine running Ash needs only Node and git, not Docker.

The API can start a session but can't say how it is going, so Ash and the session talk through two branches on the forge, both deleted when the run ends:

- `claude/ash-results/<run>` carries each step's inputs (what containers see in `/ash/in`) and, when the session finishes, its outputs and check results. Ash looks for them every 20 seconds.
- `claude/ash-work/<run>` carries the code. Ash pushes the work before each step, and a builder session pushes its commits back. Ash then moves the work to the ticket's branch itself.

Each session first runs `.ash/cloud-start`, if the project has one and doesn't use [its container](#what-a-session-runs-in) there: put what the check needs at the start of every session there, such as starting its database. The builder's session runs `.ash/check` (and `.ash/mutate`, if the check passes) after it finishes, and the base's check before it starts. Ash records what the session reports, and the reviewers run the check again in their own sessions.

A session keeps working if Ash can't reach the forge for a while, so Ash keeps looking until the session's time is up. If it still can't, it leaves both branches there, and [the next run](running-a-ticket.md#when-a-code-host-or-tracker-cant-be-reached) reads the results of the same session instead of starting another. The session also tries its own fetches and pushes again.

Claude Code's auto mode can block a command in a cloud session, and has blocked ones that also read environment or database settings. Ash tells agents there to leave those settings to the project's own commands, and not to work around a block. If the work needs the blocked command, the agent stops and Ash asks on the ticket.

To set it up once:

1. Connect GitHub to Claude and install the Claude GitHub App on the repository.
2. Create a cloud environment for the project. Set the network to Limited with your registries, and add a setup script that installs the stack and any services the check needs, such as Postgres. Or have sessions [use the project's container](#what-a-session-runs-in), and paste what `ash cloud-setup-script` prints instead.
3. Add a repository ruleset that protects `main` and lets sessions push only `claude/*` branches.
4. In the project's checkout, once it has a `.ash` folder, run `ash cloud-setup`.

`ash cloud-setup` does what it can of the rest and guides you through what it can't. Each project needs a routine with an API trigger, and Claude only gives out a routine's token on [its web page](https://claude.ai/code/routines). So Ash copies the prompt to your clipboard, tells you what to choose there, and asks for the token, which shows once after you click **Create**, and the Fire URL, which is under the task's API trigger when you edit it. Then it:

- saves the token in `~/.ash/secrets.env`, readable only by you. The token never shows in the terminal or your shell's history
- writes `sandbox: claude-cloud`, the routine's id and the token's variable to `.ash/config.yml`, for you to commit
- offers to test it with one Claude session, which runs the project's check on the base branch and sends the result back. That shows that the token, repository, prompt and environment are right, and it deletes the branches it used

Run it again to test again, to carry on after stopping, or to replace a routine or token.

## What a session runs in

**Cloud sessions don't use the project's Containerfile unless you ask them to.** On your own machine, Ash creates each container, so it builds the image from `.ash/Containerfile`. Claude creates the machine for a cloud session, and [doesn't yet let anyone replace its image](https://code.claude.com/docs/en/cloud-environments). So by default the agent and the project's check both run directly on Claude's machine, with what the cloud environment's setup script added to it.

If a project uses containers and cloud sessions, its tools are then listed in two places, and nothing in Ash compares them. Code can pass its check in one and fail in the other, or be written against a different version of a tool. To avoid that, have each session run the project's own container:

```yaml
sandbox: claude-cloud
cloud:
  routine: trig_01…
  container: true
```

Each session then builds the Containerfile on Claude's machine and starts the services in `services.yml` beside it. The check, mutation testing and every project command the agent runs go through that container. The agent itself stays outside, and edits the same files. If the image doesn't build or a service doesn't start, the run stops and says why: it never carries on with Claude's own tools instead. Each session's own log of this is in the run's `logs` folder, and Ash says how long the container took to start.

|                                      | In a container Ash creates    | In a cloud session                           | In a cloud session with `container: true` |
| ------------------------------------ | ----------------------------- | -------------------------------------------- | ----------------------------------------- |
| System and tools                     | `.ash/Containerfile`          | Claude's Ubuntu image, plus the setup script | `.ash/Containerfile`                      |
| Services, and settings to reach them | `.ash/services.yml`           | the setup script and `.ash/cloud-start`      | `.ash/services.yml`                       |
| Variables                            | `env` in `.ash/config.yml`    | the cloud environment's own variables        | `env` in `.ash/config.yml`                |
| Network                              | `egress` in `.ash/config.yml` | the cloud environment's network access       | the cloud environment's network access    |
| Processor                            | your machine's, often ARM     | x86-64                                       | x86-64                                    |

### Using the container

- **Allow the hosts the build needs** in the cloud environment's network access: the image's registry, and wherever its packages come from. Claude's list of common hosts has Docker Hub and Ubuntu's packages but not Debian's, so an image based on Debian that installs packages with `apt-get` needs `deb.debian.org`. Ash itself installs git that way if the image has none.
- **Build the image ahead of time.** `ash cloud-setup-script` prints a setup script for the cloud environment, in place of one that installs tools. Claude keeps what it builds for about two days, so sessions start without building. Without it, starting took about two minutes in every session of our first ticket, half of that run's time. Print and paste it again when the Containerfile or `services.yml` changes: until you do, each session builds the new image itself. Claude doesn't keep the result of a setup that takes longer than about five minutes.
- **Images can still differ slightly** if the Containerfile names a moving tag or installs the newest version of something. Pin the versions, and the base image by its digest, if that matters to you.
- **`ash cloud-setup` tests the container too.** Its test session builds it and runs the check inside.
- **`.ash/cloud-start` doesn't run**, because the services come from `services.yml`.
- **A Containerfile [shared between projects](configuration.md#sharing-settings-between-projects) works if it has no `COPY` or `ADD` from its own folder.** Ash sends its text to the session on a branch of the project's repository, so people who can read the repository could read it while the ticket runs. The same goes for `env`.

### Without the container

- **Pin the same versions in both places**, and change the setup script whenever the Containerfile or `services.yml` changes. The setup script lives in the cloud environment, not in the repository, so a pull request can't change it.
- **Let the project pin its own tools where its stack can**, with a version file or a lockfile in the repository. Both places then read the same one.
- **Run the project's own CI on every pull request**, in the image you treat as the reference.

The same question applies to any other cloud provider Ash supports in future. Where a provider lets Ash supply the image, it can use the Containerfile directly. Where it insists on its own machine, the container has to be built inside, as here.

## Several repositories

One `ash serve` can run cloud sessions for several repositories. Each needs its own routine, because a routine is tied to its repositories and environment, and its token works only for that routine. Name all the checkouts at once:

```sh
ash cloud-setup ~/Code/api ~/Code/web
```

Each token gets a variable named after its repository, and the repository's `.ash/config.yml` says which:

```yaml
sandbox: claude-cloud
cloud:
  routine: trig_01…
  token_env: ASH_ROUTINE_TOKEN_API
```

Load the tokens where Ash runs, and watch the repositories together:

```sh
. ~/.ash/secrets.env
```

```sh
ash serve --repo owner/api owner/web
```

- The config holds the variable's name, never the token. The name must be `ASH_ROUTINE_TOKEN` or start with `ASH_ROUTINE_TOKEN_`, in capitals, digits and underscores, so that a repository's config can't have Ash send one of your other secrets.
- Without `token_env`, Ash uses `ASH_ROUTINE_TOKEN`. With it, Ash uses only the variable it names: if that is empty, the run stops before it pushes or starts anything, and says which variable is missing.
- Set `cloud.routine` in each repository too. `ASH_ROUTINE_ID` is one id for every repository without its own.
- To set it up without `ash cloud-setup`, `ash cloud-prompt` prints the routine's prompt, and `ash init --sandbox claude-cloud --routine trig_01… --routine-token-env ASH_ROUTINE_TOKEN_API` writes the config.
- `ash doctor`, run in each repository's checkout, says which variable that repository needs and whether it is set.

## Limits

Routines are a research preview, and the fire API is experimental. A routine takes 30 fires an hour, and a ticket uses about 6 (plan, build, two reviews and a fix round). Cloud sessions can't resolve merge conflicts yet, so a conflicted pull request stops for a person. Every role uses the routine's model, and only Claude Code runs there. A session that sends nothing back within the time limits fails the run, and the log gives its session URL so a person can look.
