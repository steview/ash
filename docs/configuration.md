# Configuration

A project's `.ash/` folder holds `Containerfile`, `check`, and optionally `services.yml` and `config.yml`, which only lists what differs from the defaults. [`ash init`](setup.md) writes a starting set for the stack it finds: Node, Python, Go, Rust or Ruby, or a placeholder.

The `Containerfile` is an ordinary Dockerfile: it says what the containers agents work in have installed. Ash adds git, the coding agent and a non-root user on top. To keep it somewhere else in the project, set `image` in `.ash/config.yml`, or give `ash init --containerfile` the path. Claude cloud sessions [use it, and `services.yml`, only with `cloud.container: true`](cloud-sessions.md#what-a-session-runs-in): otherwise the cloud environment's setup script installs the tools and services.

## Databases and other services

If the check needs a database or another service, describe it in `.ash/services.yml`. Ash starts each one in a container of its own beside the work, for every run, and removes it afterwards. It doesn't read a compose file.

```yaml
postgres:
  image: docker.io/library/postgres:17
  env:
    POSTGRES_USER: shop
    POSTGRES_PASSWORD: shop
  ready: pg_isready -h localhost -U shop
  worker_env:
    DATABASE_URL: postgres://shop:shop@postgres:5432/shop
```

The name, here `postgres`, is also the host name that the work reaches it by. `ready` is a command that Ash runs inside the service until it succeeds. `worker_env` is what the check and the agents get in their environment, such as the service's address. Never put a real password here.

## Sharing settings between projects

Projects that belong together can use one config, one Containerfile, or both. Keep them outside the projects, and have `ash init` make them or link to them:

```sh
cd ~/Code/suite/shop
ash init --config ~/Code/suite/ash/config.yml --containerfile ~/Code/suite/ash/Containerfile
cd ../blog
ash init --config ~/Code/suite/ash/config.yml
```

The first command makes both files, because they aren't there yet. The second links to the config, which already names the Containerfile. Without options, `ash init` asks where each should be. Each project's `.ash/config.yml` then starts from the shared one:

```yaml
extends: ~/Code/suite/ash/config.yml
egress:
  allow: [api.example.com]
```

- **The project's own settings win.** Groups such as `egress` combine setting by setting. Lists and single values replace the shared ones. A project that names a different agent takes none of the shared agent's settings.
- **What is about one project stays with it.** When `ash init` makes a shared config, it leaves `base`, `check`, `services`, `mutation`, `screenshots`, `cloud` and an `image` inside the project in the project's own file. If the project had settings, the rest move to the shared file.
- **A change to a shared file applies to every project from its next run**, with no commit or review in any of them. Git doesn't track it unless you keep that folder in a repository.
- **Paths start with `/` or `~/`.** The files must be at that path on each machine that runs Ash, which includes a server but not Claude's cloud sessions: Ash reads the config itself, and sends [cloud sessions](cloud-sessions.md#what-a-session-runs-in) the Containerfile if they use one.
- **You allow each file once on each machine.** The path comes from the project's repository, so Ash doesn't open the file until someone has given or confirmed it there in `ash init`. The list is in `~/.ash/shared-files.json`. A Containerfile that a shared config names needs no permission of its own.
- **Give a shared Containerfile a folder of its own.** That folder is what its `COPY` lines can use. Ash rebuilds the image when the Containerfile changes, but not when only a file it copies does.
- A shared config can't extend another one.

## Who commits are from

Ash's commits use the machine's global git name and email unless you choose others. Set `commits` in `.ash/config.yml` for everyone who runs Ash on the project:

```yaml
commits:
  name: Your Name
  email: you@example.com
```

Or export `ASH_COMMIT_NAME` and `ASH_COMMIT_EMAIL` to choose for one machine, on every project. They win over the file, and your git settings are never changed. On a public repository, use an address you're happy to publish, such as GitHub's `noreply` one. `ash doctor` shows the name and email in use. Cloud sessions use the chosen ones too, and otherwise the session's own git identity.

Coding agents may also credit themselves in commit messages, with a co-author line or a link to their session. To leave those out, set `credit_agent: false` under `commits`, or export `ASH_COMMIT_CREDIT_AGENT=false` for one machine. Ash then removes the lines Claude Code and OpenCode add, before it opens the pull request, and keeps any that credit people. For cloud sessions, choose a name and email as well: a session's own git identity can be Claude's.

## Notifications

GitHub is the record, but Ash can also nudge people when a run ends. List targets under `notify` in `.ash/config.yml`: `type` is `slack` (an incoming webhook) or `webhook` (any URL that takes JSON). `url_env` names the environment variable that holds the URL, because webhook URLs are secrets, and `on` can limit which outcomes are sent, such as `[stopped, draft-pr-opened]`. A failed notification is logged and never fails the run.

## Who tickets are assigned to

Ash leaves assignees alone unless you set `assign` in `.ash/config.yml`:

```yaml
assign: me
```

Ash then assigns each ticket when it starts work on it, if nobody has it yet. It never replaces someone. `me` is whoever Ash signs in as, so when several people run Ash on a project, each ticket shows whose Ash is on it. To always use one person, give their name in the tracker instead: a GitHub or GitLab username, or a Linear display name or email. With a [GitHub App](control-plane.md#webhooks-and-a-github-app), Ash can't tell who is running it, so give a name. If someone can't be assigned, Ash logs why and carries on with the ticket.

## Ticket statuses

Ash moves each ticket through your tracker's own statuses, with nothing to set up: to **In progress** when it starts planning or building, and to **In review** once its pull request is ready for review. A ticket stays in progress while its pull request is a draft, or while Ash waits for an answer. Where there is no status for review, it stays in progress. If the pull request is closed without being merged, `ash serve` moves the ticket back to In progress.

Ash looks for the usual names, and otherwise takes the first status your tracker counts as started. If that picks the wrong one, name yours in `.ash/config.yml`:

```yaml
statuses:
  in_progress: Coding
  review: Peer review
```

`statuses: false` leaves statuses alone. Ash never closes or reopens a ticket, except to mark [one in a file](tickets-in-files.md) done when its pull request is merged, and if a status can't be changed, it logs why and carries on. The `ash:` labels stay, because they steer the work. [Each tracker](trackers-and-code-hosts.md#ticket-statuses) has its own conditions.

## Project board

`board` names a board for `ash serve` to keep up to date: see [Project boards](project-boards.md).

## Cloud sessions

With `sandbox: daytona`, `daytona` says how much [a run's machine](daytona.md) may use.

With `sandbox: claude-cloud`, `cloud` says which routine runs the project's [cloud sessions](cloud-sessions.md):

```yaml
sandbox: claude-cloud
cloud:
  routine: trig_01…
  token_env: ASH_ROUTINE_TOKEN_API
```

`routine` is its API trigger id. `token_env` names the environment variable that holds its token, for when Ash runs [several repositories](cloud-sessions.md#several-repositories), each with a routine of its own. It must start with `ASH_ROUTINE_TOKEN_`. Without it, Ash uses `ASH_ROUTINE_TOKEN`. Keep both in the project's own file, not in a shared config: a token works only for its own routine.
