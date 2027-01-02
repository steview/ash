# The control plane

`ash serve` runs the workflow without anyone typing `ash run`. Every 30 seconds it reads each project's tracker and forge and:

- **Claims** each open ticket labelled `ash:go` by [someone who can write](who-ash-listens-to.md) that isn't blocked, [in any repository](dependency-trees.md#tickets-in-several-repositories), or an epic, and each ticket whose pull request has merge conflicts or [fails the project's CI](pull-requests.md#when-the-projects-ci-fails). A claim is a row in a local SQLite database (`~/.ash/ash.db`) that allows one active run per ticket, so a ticket can never run twice at once.
- **Starts** claimed tickets oldest first, never more than `--max-runs` at once (default 2). Each run moves the ticket on by one phase, as `ash run` does.
- **Learns** from each of Ash's pull requests once people merge or close it: see [Learning from reviews](learning-from-reviews.md). It takes one of the `--max-runs` places, and shows in the ledger as `owner/name!71`.
- **Records** every run in a ledger from real clocks and outcomes. `ash ledger` prints it.
- **Tidies** labels that no longer match what is happening: a "working" label with no run, "PR open" when the pull request was closed, and Ash's labels on closed tickets. A ticket whose pull request was closed without being merged goes [back to In progress](configuration.md#ticket-statuses). A ticket whose run failed loses `ash:go`, so it isn't retried in a loop.
- **Redraws** an epic's dependency tree when one of its tickets finishes, and every few minutes. A ticket waiting on a blocker starts by itself once the blocker closes, if it has `ash:go`.
- **Updates** the [project board](project-boards.md), if a project's config names one.

## Interruptions

If a code host or tracker still can't be reached after [a few tries](running-a-ticket.md#when-a-code-host-or-tracker-cant-be-reached), the ticket's run ends as `interrupted`. Its finished work is kept and it stays labelled as being worked on. `ash serve` carries on with it from the step that failed after 5 minutes, then 15, 30, 60 and 120 if it is interrupted again, also if Ash restarts in between. Adding `ash:go` makes it carry on at once. After the sixth interruption in a row, the run fails, and Ash says so on the ticket. The status page shows interrupted tickets with those that haven't started.

If Ash itself stops in the middle of a run, because its machine restarts, it crashes or you press Ctrl-C twice, the run ends as `cut-off`. The next time `ash serve` starts, it carries on with the ticket at once. Finished steps are kept. The step that was cut off is done again from its beginning, on the code as it was before that step, and a builder that was fixing something starts a new session. If Ash was writing to the code host or tracker, it first looks whether the comment or pull request is there already, so nothing is posted twice. This works the same in containers here, in [Daytona](daytona.md) and in [Claude cloud sessions](cloud-sessions.md), where Ash goes back to waiting for a session that is still working.

After the third time in a row that Ash is cut off in the same ticket, it stops starting it, says so on the ticket and labels it `ash:needs-human`, in case that ticket is what brings Ash down. Add `ash:go` to carry on from the last finished step.

## Usage guard

On a Claude subscription, Claude Code reports how much of your weekly and 5-hour limits is spent, and `ash serve` keeps the latest reading after each agent. Once 90% of the weekly limit is spent, Ash stops starting tickets until it resets. `--pause-at 80` changes the threshold, and `--pause-at off` turns the guard off. If any limit runs out, including the 5-hour one, Ash waits for that to reset too, because a ticket started then would only fail. Running tickets carry on. Queued ones keep their place and are labelled `ash:paused`, and start by themselves after the reset. A ticket that fails because the limit ran out needs `ash:go` again, which queues it with the rest.

`ash ledger` shows each run's cost at API prices (a subscription isn't charged it), how much of the week was spent when it ended, and when the limits reset. The guard knows only what Ash's own agents last reported: it doesn't see your other Claude use until the next one runs. A pause holds every project `ash serve` watches. Claude cloud sessions, API keys and other agents report no limits, and `ash run` ignores the guard.

## Status page

While `ash serve` runs, open <http://127.0.0.1:4274> to see what is waiting for you, what is running and its latest step, what hasn't started and why, pull requests whose CI is running or has failed, recent outcomes, and your usage limits. It reloads itself every 10 seconds and is read-only: you still act on the ticket or pull request it links to. `--status-port 5000` moves it, and `--status-port off` turns it off. If the port is taken, for example by a second `ash serve`, Ash logs that and carries on without the page.

The page names private tickets and has no sign-in, so it only answers on the machine that runs Ash. Anyone who can use that machine can open it, and so could a worker you have given an open network (`egress.mode: off` or `log`) on a runtime that lets containers reach the host. To see a server's page, tunnel to it with `ssh -L 4274:127.0.0.1:4274 your-server` rather than publishing it. In the container image it stays inside the container unless you run that with `--network host`.

## Webhooks and a GitHub App

With `--webhook-port 8080` and `ASH_WEBHOOK_SECRET` set, `ash serve` also listens for GitHub webhooks. A signed delivery about issues, comments, pull requests, reviews or finished CI on a watched repository wakes the next poll at once. Repeats, other repositories and Ash's own events are ignored, and polling slows to every 5 minutes as a backstop. A webhook only makes Ash look sooner: what it does always comes from reading GitHub. With `ASH_GITHUB_APP_ID` and `ASH_GITHUB_APP_PRIVATE_KEY_FILE` set, Ash signs in as that GitHub App instead of with a personal token. It uses hour-long installation tokens, refreshed as they run out, for both the API and git, so its comments and pushes come from the App's bot. The App needs read and write access to Issues, Pull requests and Contents, read access to Checks, Actions and Commit statuses, and the Issues, Issue comment, Pull request, Pull request review, Pull request review comment and Check suite events.

## On a server

[`deploy/vm`](../deploy/vm) runs `ash serve` as a systemd service on a fresh Ubuntu 24.04 machine, such as a free Oracle Cloud Arm VM, with Caddy in front for HTTPS. A host name like `203.0.113.7.sslip.io` needs no DNS set-up, and Caddy gets its certificate by itself. Open TCP 80 and 443 in the cloud's firewall, then:

1. Copy Ash to the server and run `sudo bash deploy/vm/setup.sh <ip>.sslip.io` there. It installs Docker, Node 22 and Caddy, lets web traffic through the server's own firewall, and creates an `ash` user and `/etc/ash/env`.
2. Copy Ash's code into `/srv/ash/app`, owned by `ash`.
3. Fill in `/etc/ash/env` (the Claude token, the App's ID, the webhook secret and the repositories to watch) and put the App's private key at `/etc/ash/github-app.pem`, readable by the `ash` group.
4. Point the GitHub App's webhook at `https://<ip>.sslip.io/`, then `sudo systemctl start ash`. Follow it with `journalctl -u ash -f`.

## Stopping

Ctrl-C stops claiming new work and waits for runs in progress to finish; a second Ctrl-C stops at once, and the next start [carries on with those runs](#interruptions). Runs start in their own process group, so Ctrl-C doesn't reach them.
