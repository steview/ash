# Claude cloud sessions

With `sandbox: claude-cloud`, each agent runs as a Claude Code cloud session on your subscription, not in a container on this machine. Ash fires a [routine](https://code.claude.com/docs/en/routines) through its API trigger once per step: planner, builder, each reviewer, each fix round. Ash still decides what runs, writes every comment and label, and opens the pull request, so a ticket's history reads the same either way. The machine running Ash needs only Node and git, not Docker.

The API can start a session but can't say how it is going, so Ash and the session talk through two branches on the forge, both deleted when the run ends:

- `claude/ash-results/<run>` carries each step's inputs (what containers see in `/ash/in`) and, when the session finishes, its outputs and check results. Ash looks for them every 20 seconds.
- `claude/ash-work/<run>` carries the code. Ash pushes the work before each step, and a builder session pushes its commits back. Ash then moves the work to the ticket's branch itself.

Each session first runs `.ash/cloud-start`, if the project has one: put what the check needs at the start of every session there, such as starting its database. The builder's session runs `.ash/check` (and `.ash/mutate`, if the check passes) after it finishes, and the base's check before it starts. Ash records what the session reports, and the reviewers run the check again in their own sessions.

Claude Code's auto mode can block a command in a cloud session, and has blocked ones that also read environment or database settings. Ash tells agents there to leave those settings to the project's own commands, and not to work around a block. If the work needs the blocked command, the agent stops and Ash asks on the ticket.

To set it up once:

1. Connect GitHub to Claude and install the Claude GitHub App on the repository.
2. Create a cloud environment for the project. Set the network to Limited with your registries, and add a setup script that installs the stack and any services the check needs, such as Postgres. Sessions [don't use the Containerfile](#what-a-session-runs-in), so give both the same versions.
3. Create a routine on that environment and repository. Its prompt is the text `ash cloud-prompt` prints. Its model is the one every role uses.
4. Add an API trigger to the routine and generate its token. Put the trigger id in `.ash/config.yml` as `cloud: { routine: trig_… }` (or export it as `ASH_ROUTINE_ID`), and export the token as `ASH_ROUTINE_TOKEN`.
5. Add a repository ruleset that protects `main` and lets sessions push only `claude/*` branches.

## What a session runs in

**Cloud sessions don't use the project's Containerfile.** On your own machine, Ash creates each container, so it builds the image from `.ash/Containerfile`. Claude creates the machine for a cloud session, and [doesn't yet let anyone replace its image](https://code.claude.com/docs/en/cloud-environments). So the agent and the project's check both run directly on Claude's machine, with what the cloud environment's setup script added to it.

If a project uses containers and cloud sessions, its tools are therefore listed in two places, and nothing in Ash compares them. Code can pass its check in one and fail in the other, or be written against a different version of a tool. What differs:

|                                      | In a container Ash creates    | In a Claude cloud session                    |
| ------------------------------------ | ----------------------------- | -------------------------------------------- |
| System and tools                     | `.ash/Containerfile`          | Claude's Ubuntu image, plus the setup script |
| Services, and settings to reach them | `.ash/services.yml`           | the setup script and `.ash/cloud-start`      |
| Variables                            | `env` in `.ash/config.yml`    | the cloud environment's own variables        |
| Network                              | `egress` in `.ash/config.yml` | the cloud environment's network access       |
| Processor                            | your machine's, often ARM     | x86-64                                       |

To keep the two close:

- **Pin the same versions in both**, and change the setup script whenever the Containerfile or `services.yml` changes. The setup script lives in the cloud environment, not in the repository, so a pull request can't change it.
- **Let the project pin its own tools where its stack can**, with a version file or a lockfile in the repository. Both places then read the same one.
- **Run the project's own CI on every pull request**, in the image you treat as the reference.

The same question applies to any other cloud provider Ash supports in future: where the provider lets Ash supply the image, the Containerfile can be used, and where it creates the machine from its own image, it can't.

## Several repositories

One `ash serve` can run cloud sessions for several repositories. Each needs its own routine, because a routine is tied to its repository and environment, and a routine's token works only for that routine. So do the steps above for each repository, and give each token a variable of its own. Name that variable in the repository's `.ash/config.yml`:

```yaml
sandbox: claude-cloud
cloud:
  routine: trig_01…
  token_env: ASH_ROUTINE_TOKEN_API
```

Or let `ash init --sandbox claude-cloud --routine trig_01… --routine-token-env ASH_ROUTINE_TOKEN_API` write it. Then export every token where Ash runs, such as in `~/.ash/secrets.env`, and watch the repositories together:

```sh
export ASH_ROUTINE_TOKEN_API='…'
export ASH_ROUTINE_TOKEN_WEB='…'
```

```sh
ash serve --repo owner/api owner/web
```

- The config holds the variable's name, never the token. The name must be `ASH_ROUTINE_TOKEN` or start with `ASH_ROUTINE_TOKEN_`, in capitals, digits and underscores, so that a repository's config can't have Ash send one of your other secrets.
- Without `token_env`, Ash uses `ASH_ROUTINE_TOKEN`. With it, Ash uses only the variable it names: if that is empty, the run stops before it pushes or starts anything, and says which variable is missing.
- Set `cloud.routine` in each repository too. `ASH_ROUTINE_ID` is one id for every repository without its own.
- `ash doctor`, run in each repository's checkout, says which variable that repository needs and whether it is set.

## Limits

Routines are a research preview, and the fire API is experimental. A routine takes 30 fires an hour, and a ticket uses about 6 (plan, build, two reviews and a fix round). Cloud sessions can't resolve merge conflicts yet, so a conflicted pull request stops for a person. Every role uses the routine's model, and only Claude Code runs there. A session that sends nothing back within the time limits fails the run, and the log gives its session URL so a person can look.
