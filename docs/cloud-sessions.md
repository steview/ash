# Claude cloud sessions

With `sandbox: claude-cloud`, each agent runs as a Claude Code cloud session on your subscription, not in a container on this machine. Ash fires a [routine](https://code.claude.com/docs/en/routines) through its API trigger once per step: planner, builder, each reviewer, each fix round. Ash still decides what runs, writes every comment and label, and opens the pull request, so a ticket's history reads the same either way. The machine running Ash needs only Node and git, not Docker.

The API can start a session but can't say how it is going, so Ash and the session talk through two branches on the forge, both deleted when the run ends:

- `claude/ash-results/<run>` carries each step's inputs (what containers see in `/ash/in`) and, when the session finishes, its outputs and check results. Ash looks for them every 20 seconds.
- `claude/ash-work/<run>` carries the code. Ash pushes the work before each step, and a builder session pushes its commits back. Ash then moves the work to the ticket's `ash/…` branch itself.

Each session first runs `.ash/cloud-start`, if the project has one: put what the check needs at the start of every session there, such as starting its database. The builder's session runs `.ash/check` (and `.ash/mutate`, if the check passes) after it finishes, and the base's check before it starts. Ash records what the session reports, and the reviewers run the check again in their own sessions.

Claude Code's auto mode can block a command in a cloud session, and has blocked ones that also read environment or database settings. Ash tells agents there to leave those settings to the project's own commands, and not to work around a block. If the work needs the blocked command, the agent stops and Ash asks on the ticket.

To set it up once:

1. Connect GitHub to Claude and install the Claude GitHub App on the repository.
2. Create a cloud environment for the project. Set the network to Limited with your registries, and add a setup script that installs the stack and any services the check needs, such as Postgres.
3. Create a routine on that environment and repository. Its prompt is the text `ash cloud-prompt` prints. Its model is the one every role uses.
4. Add an API trigger to the routine and generate its token. Put the trigger id in `.ash/config.yml` as `cloud: { routine: trig_… }` (or export it as `ASH_ROUTINE_ID`), and export the token as `ASH_ROUTINE_TOKEN`.
5. Add a repository ruleset that protects `main` and lets sessions push only `claude/*` branches.

Limits: routines are a research preview, and the fire API is experimental. A routine takes 30 fires an hour, and a ticket uses about 6 (plan, build, two reviews and a fix round). Cloud sessions can't resolve merge conflicts yet, so a conflicted pull request stops for a person. Every role uses the routine's model, and only Claude Code runs there. A session that sends nothing back within the time limits fails the run, and the log gives its session URL so a person can look.
