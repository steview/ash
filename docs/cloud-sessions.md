# Claude cloud sessions

With `sandbox: claude-cloud`, each agent runs as a Claude Code cloud session on your subscription, not in a container on this machine. Ash fires a [routine](https://code.claude.com/docs/en/routines) through its API trigger once per step: planner, builder, each reviewer, each fix round. Ash still decides what runs, writes every comment and label, and opens the pull request, so a ticket's history reads the same either way. The machine running Ash needs only Node and git, not Docker.

The API can start a session but can't say how it is going, so Ash and the session talk through two branches on the forge, both deleted when the run ends:

- `claude/ash-results/<run>` carries each step's inputs (what containers see in `/ash/in`) and, when the session finishes, its outputs and check results. Ash looks for them every 20 seconds.
- `claude/ash-work/<run>` carries the code. Ash pushes the work before each step, and a builder session pushes its commits back. Ash then moves the work to the ticket's branch itself.

Each session first runs `.ash/cloud-start`, if the project has one: put what the check needs at the start of every session there, such as starting its database. The builder's session runs `.ash/check` (and `.ash/mutate`, if the check passes) after it finishes, and the base's check before it starts. Ash records what the session reports, and the reviewers run the check again in their own sessions.

A session keeps working if Ash can't reach the forge for a while, so Ash keeps looking until the session's time is up. If it still can't, it leaves both branches there, and [the next run](running-a-ticket.md#when-a-code-host-or-tracker-cant-be-reached) reads the results of the same session instead of starting another. The session also tries its own fetches and pushes again.

Claude Code's auto mode can block a command in a cloud session, and has blocked ones that also read environment or database settings. Ash tells agents there to leave those settings to the project's own commands, and not to work around a block. If the work needs the blocked command, the agent stops and Ash asks on the ticket.

To set it up once:

1. Connect GitHub to Claude and install the Claude GitHub App on the repository.
2. Create a cloud environment for the project. Set the network to Limited with your registries, and add a setup script that installs the stack and any services the check needs, such as Postgres.
3. Add a repository ruleset that protects `main` and lets sessions push only `claude/*` branches.
4. In the project's checkout, once it has a `.ash` folder, run `ash cloud-setup`.

`ash cloud-setup` does what it can of the rest and guides you through what it can't. Each project needs a routine with an API trigger, and Claude only gives out a routine's token on [its web page](https://claude.ai/code/routines). So Ash copies the prompt to your clipboard, tells you what to choose there, and asks for the token and the Fire URL it shows you. Then it:

- saves the token in `~/.ash/secrets.env`, readable only by you. The token never shows in the terminal or your shell's history
- writes `sandbox: claude-cloud`, the routine's id and the token's variable to `.ash/config.yml`, for you to commit
- offers to test it with one Claude session, which runs the project's check on the base branch and sends the result back. That shows that the token, repository, prompt and environment are right, and it deletes the branches it used

Run it again to test again, to carry on after stopping, or to replace a routine or token.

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
