# Configuration

A project's `.ash/` folder holds `Containerfile`, `check`, and optionally `services.yml` and `config.yml`, which only lists what differs from the defaults. [`ash init`](setup.md) writes a starting set for the stack it finds: Node, Python, Go, Rust or Ruby, or a placeholder.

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
