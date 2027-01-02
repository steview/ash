# Ash's documentation

The [README](../README.md) says what Ash is for and how to start. These pages have the detail. For commands and their options, run `ash help`.

**Start here**

- [Setting up a project](setup.md): what `ash init` asks, its options, secrets, and checking the set-up with `ash doctor`
- [Running a ticket](running-a-ticket.md): each step from plan to pull request, and what happens after it opens
- [How Ash fits together](how-ash-fits-together.md): the parts, and what each can be swapped for

**Plan a feature**

- [Planning a feature](planning-a-feature.md): split a brief into tickets across repositories with `ash plan`, and create them
- [The list of repositories](repository-list.md): work out which repositories a product needs with `ash suite`

**Choose how it works**

- [Configuration](configuration.md): the `.ash/` folder, sharing settings between projects, who commits are from, and notifications
- [Branches and pull requests](pull-requests.md): how Ash names them, following your own rules and template, and fixing what the project's CI fails
- [Trackers and code hosts](trackers-and-code-hosts.md): GitHub, GitLab, Bitbucket, Azure DevOps, Linear and Jira, how to name a project, and signing in
- [Tickets in Markdown files](tickets-in-files.md): work from files in a folder, with no tracker
- [Coding agents](coding-agents.md): Claude Code, OpenCode and your own model server
- [Sandbox and network](sandbox-and-network.md): Docker, Podman, and what workers can reach
- [Daytona](daytona.md): run any agent on a rented machine instead of your own
- [Claude cloud sessions](cloud-sessions.md): run agents in the cloud instead of on your machine

**What Ash does to stay safe and useful**

- [Security gate](security-gate.md): scans for secrets and vulnerable dependencies
- [Who Ash listens to](who-ash-listens-to.md): whose comments and labels count
- [Screenshots on pull requests](screenshots.md): show what a change does to the user interface
- [Learning from reviews](learning-from-reviews.md): turn your corrections into rules

**Run it all the time**

- [The control plane](control-plane.md): `ash serve`, the usage guard, the status page and webhooks
- [Project boards](project-boards.md): keep a GitHub Project up to date with your tickets
- [Dependency trees](dependency-trees.md): epics, and which tickets can run at once

**Work on Ash**

- [Developing Ash](development.md): checks, the rehearsal sandbox and releasing
