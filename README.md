# Ash

Ash is a stack-agnostic software factory that turns tickets into reviewed pull requests. Agents run in isolated containers, coordinated by a control plane. The tracker, code host, container runtime and LLM are all swappable, with strong defaults over configuration. Built in TypeScript on Node.

Ash is inspired by [Bishop](https://github.com/andypike/bishop), Andy Pike's ticket-driven workflow for Claude Code. Ash is a separate project and contains no code or text from Bishop.

**Status:** early. Ash is being built against a rehearsal sandbox before it works on real projects.

## Getting started

```sh
npm install --global @steview/ash   # needs Node 22.13 or later
cd your-project
ash init                            # asks how Ash should work here, and sets it up
```

`ash init` asks where the project's code and tickets live, which command checks it, where agents run, which agent does the work, whether you approve plans first and who commits are from. It suggests an answer to each from what it finds. You see the settings before anything is written. It then writes the `.ash/` folder, offers to add Ash's labels to your tracker, runs the checks `ash doctor` makes, and lists what is left to do, including which secrets are missing and where to put them.

**Answer with options instead.** Each question has an option, and one that is given isn't asked. `--yes` asks nothing at all: it takes the options you give, and the defaults for the rest. So does running it without a terminal, as in a script.

```sh
ash init --sandbox podman --no-plan-review        # asks everything else
ash init --yes                                    # all defaults, no questions
ash init --yes --repo owner/name --check "make test" --commit-name "Your Name" --commit-email you@example.com
```

| Option                                           | What it answers                                                                                                                     | Default                                  |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `--repo <project>`                               | [Where code and tickets live](#where-tickets-and-code-live)                                                                         | the `origin` remote, with its own issues |
| `--base <branch>`                                | The branch Ash works from                                                                                                           | the remote's default branch, else `main` |
| `--check <command>`                              | What says the project is healthy                                                                                                    | the usual one for the stack              |
| `--base-image <image>`                           | The image to start `.ash/Containerfile` from                                                                                        | the usual one for the stack              |
| `--sandbox docker\|podman\|claude-cloud`         | Where agents run. `--routine <id>` goes with `claude-cloud`                                                                         | `docker`                                 |
| `--agent claude-code\|opencode`                  | The [coding agent](#coding-agents). `--model <model>` names its model; `--endpoint <url>` and `--context <tokens>`, your own server | `claude-code`                            |
| `--plan-review`, `--no-plan-review`              | Whether a person approves plans                                                                                                     | they do                                  |
| `--commit-name <name>`, `--commit-email <email>` | Who commits are from                                                                                                                | this machine's git settings              |
| `--credit-agent`, `--no-credit-agent`            | Whether the agent may credit itself in commits                                                                                      | it may                                   |
| `--labels`, `--no-labels`                        | Whether to add Ash's labels to the tracker                                                                                          | with `--yes`, only if `--repo` is given  |

**Run it again to change something.** The current settings are then the suggested answers, and it changes only those you answer differently, keeping the file's comments. It never overwrites `.ash/check` or `.ash/Containerfile`.

**Secrets are never asked for, and no option takes one.** Ash reads them from its environment. `ash init` names the ones that are missing, and says how to get each and where to keep it: `~/.ash/secrets.env`, outside the project, which you load with `. ~/.ash/secrets.env` in each terminal that runs Ash. When it asks questions, it makes that file for you, readable only by you. It never opens one that is there.

## How Ash fits together

Each part below can be swapped on its own, and each has a working default.

| Part                 | What it is                                                                                                                                                                             | Options today                                                                                                                          |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| **Tracker**          | Where tickets live. Ash reads a ticket, posts its plan and questions as comments, and shows progress with `ash:` labels.                                                               | GitHub Issues (default), GitLab issues, Linear                                                                                         |
| **Code host**        | Where the repository lives. Ash pushes a branch there and opens the pull request.                                                                                                      | GitHub (default), GitLab                                                                                                               |
| **Coding agent**     | The AI tool that does the work. Each role can use a different one: planner, builder, the two reviewers, the fixer and the learner.                                                     | Claude Code (default), OpenCode (also with a local model)                                                                              |
| **Sandbox**          | Where agents run. Each worker is isolated, with only the ticket's checkout, its services (such as a database) and a filtered network.                                                  | Docker (default, which includes OrbStack, Docker Desktop and Colima), Podman, Claude Code cloud sessions                               |
| **Egress proxy**     | The worker's only way out to the internet. It allows the agent's own hosts, package registries and anything you list, and logs the rest.                                               | `enforce` (default), `log`, `off`                                                                                                      |
| **Check**            | The project's own definition of done: `.ash/check` runs its tests, linters and so on, and an optional `.ash/mutate` runs mutation testing on the changed code. Both run before review. | Any scripts your stack needs                                                                                                           |
| **Screenshots**      | An optional `.ash/screenshots` takes pictures of the user interface, and the pull request shows the ones the change alters, before and after.                                          | Any script that writes image files                                                                                                     |
| **Security gate**    | Scans each change for secrets and for known vulnerabilities in the dependencies it adds, before anything is pushed.                                                                    | [Betterleaks](https://github.com/betterleaks/betterleaks) and [OSV-Scanner](https://google.github.io/osv-scanner/), each on by default |
| **Control plane**    | `ash serve`. It watches for tickets labelled `ash:go`, runs them in parallel, and records each run in a ledger.                                                                        | Any machine, a server with GitHub App webhooks, or the `ghcr.io/steview/ash` image                                                     |
| **Project settings** | `.ash/config.yml` in the project's repository, created by `ash init` and checked by `ash doctor`.                                                                                      | One file per project                                                                                                                   |

## Commands

These run Ash from a checkout of this repository. With the npm package installed, leave out `pnpm`.

```sh
pnpm install
pnpm ash init ../my-project              # set a project up
pnpm ash tree owner/repo#12             # an epic's dependency tree, from GitHub
pnpm ash tree owner/repo#12 --update    # ...and redraw it in the epic's description
pnpm ash tree --file sandbox/pantry/scenario.yml --mermaid
pnpm ash sandbox reset sandbox/pantry/scenario.yml --yes
pnpm ash run owner/repo#30              # move a ticket on: post a plan, or build it and open a PR
pnpm ash run owner/repo#30 --no-plan    # build straight away, without a reviewed plan
pnpm ash run owner/repo#30 --no-pr      # don't write to GitHub: print the plan, or keep the branch here
pnpm ash run owner/repo#30 --verbose    # show all check output live, not only the end when it fails
pnpm ash serve --repo owner/repo        # the control plane: start tickets labelled ash:go
                                        # ...with a status page at http://127.0.0.1:4274
pnpm ash run linear:ASH-12 --repo gitlab:group/app  # a Linear ticket, with its code on GitLab
pnpm ash learn owner/repo 71            # learn from a finished pull request; ash serve does it by itself
pnpm ash ledger                         # every run the control plane has recorded, and the usage limits
```

Ash finds a GitHub token in `GITHUB_TOKEN`, then `GH_TOKEN`, then `gh auth token`.

### Where tickets and code live

Tickets live in a tracker and code in a forge. GitHub and GitLab are both; Linear is a tracker, paired with a GitHub or GitLab project for the code. Name a project on the command line as:

| Project                        | Code                       | Tickets           | Sign-in                                                                                        |
| ------------------------------ | -------------------------- | ----------------- | ---------------------------------------------------------------------------------------------- |
| `owner/name`                   | GitHub                     | GitHub issues     | as above                                                                                       |
| `gitlab:group/name`            | GitLab (subgroups allowed) | GitLab issues     | `GITLAB_TOKEN`, an access token with the `api` scope; `GITLAB_URL` for a self-managed instance |
| `owner/name@linear:ASH`        | GitHub                     | Linear team `ASH` | `LINEAR_API_KEY`, a personal API key, as well as the forge's                                   |
| `gitlab:group/name@linear:ASH` | GitLab                     | Linear team `ASH` | both                                                                                           |

A ticket adds its number: `owner/name#12`, `gitlab:group/name#12`. A Linear ticket can also be named as Linear names it, with the code's project in `--repo`: `ash run linear:ASH-12 --repo owner/name`. Everything else works the same way: the same labels (created in the tracker on first use), the same markers on Ash's comments, and merge requests stand in for pull requests on GitLab. A few things differ:

- **GitLab.** A draft is marked by its title (`Draft: …`). Comments on lines of the diff reach the builder; GitLab's approvals have no text, so there are no review summaries. Blocking links need GitLab Premium, and sub-issues aren't read, so on the free tier nothing counts as blocked and epics have no tree.
- **Linear.** Ash's hidden comment markers show as a small `[ash:plan]` line, because Linear's editor doesn't keep HTML. Blocking comes from Linear's "blocks" relations and epics from sub-issues, both within the team. The pull request says `Closes ASH-12`, which Linear's GitHub and GitLab integrations use to link it and close the ticket on merge. Without an integration the ticket stays open after the merge, and the control plane takes its "PR open" label off.

Git signs in to GitLab with the token through an extra header in its environment, never in a remote URL. Webhooks are GitHub's only: watch other projects by polling.

### Running a ticket

`ash run` moves one ticket on by one phase. Each run works in a fresh clone in its run folder (`~/.ash/runs/<owner>-<repo>-<number>`), in containers built from the project's `.ash/Containerfile` plus the coding agent, with the services in `.ash/services.yml` beside it. Both files are read from the base branch, never from the change: building an image and pulling a service's aren't held to the network allowlist (see **Network** below), so a change to them takes effect once people merge it, and the pull request says it wasn't tried. Agents never have GitHub access; Ash does all the writing. Git on that clone runs in a container too: Ash takes the commits out of it into a repository of its own, and scans and pushes from there.

1. **Plan.** A ticket with no plan gets one. The planner investigates without changing anything and writes a plan with a short **Digest** for people first, then the full **Detail** for the builder. Ash posts it on the ticket and labels it `ash:plan-review`.
2. **Approve.** A person reads the digest, replies with any changes, and adds `ash:go`. Small, fully specified tickets can be labelled `ash:no-plan` to skip planning.
3. **Build.** Ash runs the project's check on the base first, so a failure that was already there is known. The builder works test first in small commits, following the plan and any replies.
4. **Gate.** Ash scans the change for secrets and unsafe dependencies (see [Security gate](#security-gate)). It runs the check on the branch, then mutation testing on the changed code if the project has `.ash/mutate` (it gets `ASH_BASE`, has a time limit, and reports rather than fails).
5. **Review.** Two reviewers read the change: one for code quality, one for whether it does what the ticket asks. Each gives a verdict and an **Evidence** section that names the code and the test behind each behaviour and acceptance criterion. An approval with no evidence is sent back once; if it still has none, the pull request says so, so a person checks that part. On Claude Code, reviewers use the `opus` model unless `roles.code_review` or `roles.correctness_review` names another. Anything a reviewer changes is thrown away.
6. **Fix.** If the check fails, the security gate finds something or a reviewer asks for changes, the builder carries on in the same session and fixes it, up to `review.max_fix_rounds` times (default 2).
7. **Pull request.** Ash pushes the branch and opens a pull request with the summary, [screenshots](#screenshots-on-pull-requests) if the project takes them, the plan, the gate results and both reviews, and labels the ticket `ash:pr-open`. If the gate still isn't met, the pull request is a draft and the ticket is labelled `ash:needs-human`. If the check can't tell anything about the change, because its command can't start or the base already fails it, Ash doesn't spend fix rounds on it: the reviewers still read the code, and the pull request is a draft titled `[unverified]` and labelled `ash:unverified`.

8. **After the pull request opens.** Comment on the pull request as you would for a person: general comments, a review, or comments on lines. Then add `ash:go` to the ticket. Ash merges the base into the branch, the builder works through the comments since Ash's last reply, and the change goes through the gate again. Ash pushes the new commits to the same branch, updates the description and replies on the pull request, taking each comment in turn. If the pull request has merge conflicts, `ash serve` does the same by itself, once for each head commit, so a failed attempt isn't repeated until the branch moves.

9. **After the pull request closes.** Ash works out what your review teaches it: see [Learning from reviews](#learning-from-reviews).

Any agent can stop instead of guessing by writing `/ash/out/stop.md` starting with `Decision:`, `Information:` or `Access:`. Ash posts the question on the ticket and labels it `ash:needs-human`; a person answers and adds `ash:go`. If the builder stops during a fix round, Ash also opens a draft pull request with the work so far, and carries on from it once someone answers. Each role can use its own agent and model through `roles` in `.ash/config.yml`, and the output shows what each agent is doing.

`ash doctor --repo owner/name` checks Node, git, Docker, the GitHub token and its access (or that a GitLab or Linear project can be read with its token), the labels, the agent's credentials (by name only) and the `.ash/` folder, says how to fix each problem, and prints every setting in effect. It changes nothing.

A project's `.ash/` folder holds `Containerfile`, `check`, and optionally `services.yml` and `config.yml`, which only lists what differs from the defaults. [`ash init`](#getting-started) writes a starting set for the stack it finds: Node, Python, Go, Rust or Ruby, or a placeholder.

**Who commits are from.** Ash's commits use the machine's global git name and email unless you choose others. Set `commits` in `.ash/config.yml` for everyone who runs Ash on the project:

```yaml
commits:
  name: Your Name
  email: you@example.com
```

Or export `ASH_COMMIT_NAME` and `ASH_COMMIT_EMAIL` to choose for one machine, on every project. They win over the file, and your git settings are never changed. On a public repository, use an address you're happy to publish, such as GitHub's `noreply` one. `ash doctor` shows the name and email in use. Cloud sessions use the chosen ones too, and otherwise the session's own git identity.

Coding agents may also credit themselves in commit messages, with a co-author line or a link to their session. To leave those out, set `credit_agent: false` under `commits`, or export `ASH_COMMIT_CREDIT_AGENT=false` for one machine. Ash then removes the lines Claude Code and OpenCode add, before it opens the pull request, and keeps any that credit people. For cloud sessions, choose a name and email as well: a session's own git identity can be Claude's.

**Notifications.** GitHub is the record, but Ash can also nudge people when a run ends. List targets under `notify` in `.ash/config.yml`: `type` is `slack` (an incoming webhook) or `webhook` (any URL that takes JSON). `url_env` names the environment variable that holds the URL, because webhook URLs are secrets, and `on` can limit which outcomes are sent, such as `[stopped, draft-pr-opened]`. A failed notification is logged and never fails the run.

**Runtimes.** Ash drives Docker by default, which also covers OrbStack, Docker Desktop and Colima. Set `sandbox: podman` in `.ash/config.yml` to use Podman instead. Rootless Podman runs containers with `--userns=keep-id`, so files workers write still belong to you. On macOS and Windows, give the Podman machine enough memory for your project's build: the default 2 GB is too little for many compiled stacks (`podman machine set --memory 6144` with the machine stopped).

**Network.** Workers run on a private network with no route out. The only way out is Ash's egress proxy, a small container running [`egress/proxy.js`](egress/proxy.js), which lets through only the allowed hosts. Those are the agent's own (for Claude Code, `api.anthropic.com`, `platform.claude.com` and `claude.ai`; for OpenCode, `opencode.ai` and `models.opencode.ai`, or only [your own model server](#your-own-model-server)), the common package registries and GitHub's download hosts, and anything in `egress.allow` in `.ash/config.yml` (`*.example.com` matches subdomains, and `example.com:8443` allows only that port). Services are reached directly. `egress.mode` is `enforce` by default. Set it to `log` to let everything through but list unlisted hosts, or to `off` to give workers the open network. Every decision is in the run folder's `logs/egress.log`, and the pull request's gate table says what was blocked.

Claude Code signs in with `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`, for your own subscription) or `ANTHROPIC_API_KEY`. Credentials are passed to the container by name, never on a command line. On networks whose proxy inspects TLS, set `ASH_EXTRA_CA_CERT` to the proxy's certificate file.

### Security gate

Before Ash pushes a branch, it scans the change on the machine that runs it. Each scanner runs in its own container, on a copy of the commits, and the results go in the pull request's gate table.

**Secrets.** [Betterleaks](https://github.com/betterleaks/betterleaks) reads every commit the change adds, commit messages included, with no network access.

- **A sure match**, such as a provider's token or a private key, goes back to the builder to take out. Ash then combines the commits into one, so the secret isn't left in the history. If it's still there after the last fix round, **Ash doesn't push the branch**, and says on the ticket which file and line to look at. It never repeats the value.
- **A possible match**, such as a password in a local database's settings, goes to the code reviewer to judge, and is listed in the pull request for you to check. It doesn't stop the push.
- **A secret that's already on the pull request's branch** can't be taken back. Ash still pushes the fix, but the gate isn't met, and the pull request says to replace the secret.
- If the scan can't run, Ash doesn't push.

**Dependencies.** [OSV-Scanner](https://google.github.io/osv-scanner/) reads the lockfiles and manifests of most stacks, and looks each package up in the [OSV](https://osv.dev) database. Ash compares the branch with its base, so only vulnerabilities the change adds count. The builder is asked to fix those scored high or above, those with no score, and known malware. Lesser ones are listed. If any that must be fixed is left, the pull request is a draft. Package names and versions, private ones included, are sent to `api.osv.dev`; code isn't.

Both are on for every project. To change that, in `.ash/config.yml`:

```yaml
security:
  secrets: true
  dependencies: true
  severity: high # or low, medium, critical
```

To settle a false alarm or accept a risk, use the scanners' own files at the root of the base branch: `.betterleaksignore` (a fingerprint per line, from the run folder's `run.json`), `.betterleaks.toml` and `osv-scanner.toml`. Ash reads them only from the base, and ignores "allow" comments in the code, so a change can't excuse itself.

Limits: a Maven or Gradle project without a lockfile has only its direct dependencies checked. With `sandbox: claude-cloud`, sessions push their work to a temporary branch before Ash can scan it, and Ash scans only if the machine running it has Docker; otherwise the pull request says the scans didn't run.

### Screenshots on pull requests

If a project has a user interface, give it an executable `.ash/screenshots` script, and Ash's pull requests show what each change does to it. The script starts the app however your stack does, and writes PNG, JPEG, GIF or WebP files to the folder in `ASH_SCREENSHOTS`. Ash runs it on the branch and on the base, once the change has been reviewed. The pull request shows each image that differs, before and after, and each new one, and lists the rest as unchanged. A web app's script might be:

```sh
#!/bin/sh
set -eu
npm ci
npm start &
curl --silent --output /dev/null --retry 60 --retry-delay 1 --retry-connrefused http://localhost:3000
for page in home basket; do
  chromium --headless --no-sandbox --window-size=1280,800 \
    --screenshot="$ASH_SCREENSHOTS/$page.png" "http://localhost:3000/$page"
done
```

- **Put what it needs in `.ash/Containerfile`**, such as a browser or an emulator. It runs in the same sandbox as the check, with the same services and network.
- **Make it steady.** Ash compares files exactly, so a clock, an animation or random data makes an image look changed every time.
- **The builder keeps it up to date.** Ash tells it to add a picture of each screen it changes, and to look at the result.
- **Skip work when you can.** `ASH_BASE` is the base commit, so the script can exit without taking any when `git diff` shows nothing that matters to it.
- **It never fails a run.** If the script fails or takes over `timeouts.screenshot_minutes` (default 10), the gate table says so. Ash shows up to 20 images of up to 5 MB each.

Use made-up data: anyone who can see the pull request can see the images, and the secret scan can't read them. Ash keeps them in the project's repository under `refs/ash/screenshots/<ticket>`, which isn't a branch, so clones and CI ignore it. They stay after the pull request closes. To delete a ticket's, run `git push origin --delete refs/ash/screenshots/12`. Cloud sessions can't take screenshots yet.

### Learning from reviews

**Partly proven.** Claude has written a sensible rule from a test review of a finished pull request. Ash hasn't yet opened a proposal on a real project.

When people merge or close one of Ash's pull requests, `ash serve` reads what they said on it, what they said on the ticket while it was open, and any commits they pushed to it themselves. If something was corrected or turned down for a clear reason, and it would come up again on other tickets, an agent writes it as a short rule. Ash proposes the rule as a pull request that edits `.ash/rules.md`, with a link to the review behind it and why it was written. **Nothing changes until you merge it.** Edit the file on the branch first if the wording is wrong, or close the pull request to turn it down.

- **One proposal at a time.** While one is open, Ash adds what it learns next to it, on the branch `ash/rules`, and keeps your edits.
- **Once merged, every role follows the rules.** The planner, builder and reviewers get the file as it is on the base branch, so a change can't alter the rules it is judged by. Where a rule and the ticket differ, the ticket wins.
- **Reviewers must show they checked them.** An approval without a **Rules** section is sent back once, as one without evidence is. If it still has none, the pull request says so.
- **Most pull requests cost nothing.** Without a person's comment or commit, no agent runs. Comments from Ash, other apps and people who can't write to the project don't count.
- **It waits ten minutes** after a pull request closes, so you have time to say why, and looks at each one once. Pull requests that closed before Ash first watched the project are left alone: `ash learn owner/name 71` learns from any finished one, and `--no-pr` shows the result without proposing it. Commits you pushed are only noticed on pull requests opened by this version of Ash or later.

You can also write rules in `.ash/rules.md` yourself, one bullet each. `roles.learn` picks the agent and model, and `learn: false` in `.ash/config.yml` stops Ash proposing rules; it still follows the ones there.

### Coding agents

Claude Code is the default. `agent` in `.ash/config.yml` changes it for every role, and `roles` for one, so one agent can build and another review:

```yaml
agent: { provider: opencode, model: opencode/deepseek-v4.1-flash-free }
roles:
  correctness_review: { provider: claude-code, model: opus }
```

**OpenCode.** Ash installs [OpenCode](https://opencode.ai) 2 and runs it against OpenCode's own gateway, where a model is named `opencode/<model>`, or against [your own model server](#your-own-model-server). It has taken one small ticket from start to draft pull request on a local model, but hasn't yet done a whole ticket on the gateway. The gateway has free models that need no account; `OPENCODE_API_KEY`, a key from its Console, opens the paid ones. Ash insists on a named model, because some of the free ones keep or train on the code they are sent. [OpenCode's list](https://opencode.ai/docs/zen) says which, and `ash doctor` warns about them. Ash also turns off OpenCode's helper agents, which could pick a different model. On 27 December 2026, `deepseek-v4.1-flash-free` and `hy4-flash-free` were the ones stated to keep nothing. Free models come and go, and share a usage limit OpenCode doesn't publish. If OpenCode stops on that limit, the run fails and says so on the ticket; add `ash:go` to try again later.

#### Your own model server

OpenCode can also use a model server of your own, instead of its gateway: anything that speaks OpenAI's chat API, such as Ollama, LM Studio, llama.cpp or vLLM, on the machine running Ash or elsewhere. Your code then goes to that server and not to OpenCode.

```yaml
agent:
  provider: opencode
  model: qwen3-coder:30b # the server's own name for it
  endpoint:
    url: http://localhost:11434/v1
    context: 65536 # the window the server gives the model, in tokens (default 32768)
```

- **`localhost` means the machine running Ash.** Workers still have no route to it: the egress proxy lets them reach that one port, and no other on the machine.
- **On Linux, the server must listen where containers can reach it**, which is Docker's bridge address (often `172.17.0.1`) and not only `127.0.0.1`. For Ollama, set `OLLAMA_HOST`. Keep the port closed to the outside: most local servers have no sign-in. Docker Desktop and OrbStack pass connections on to `127.0.0.1` themselves.
- **Set a large context on the server too, and give `context` the same number.** Ollama's default can be as little as 4,096 tokens, less than OpenCode's own instructions, and it drops what doesn't fit without saying so. Start it with `OLLAMA_CONTEXT_LENGTH=65536`, memory allowing.
- **The model must support tool calls**, or it can't read or change files.
- **A server that wants a key** gets the one in `ASH_ENDPOINT_API_KEY`. Never put a key in the address.
- **Local models are slower and weaker than hosted ones.** If runs time out, raise `timeouts.agent_minutes`. Ash's checks and reviews are the same whichever model does the work, but small models struggle with the reviewer's job, so consider a stronger one there. In a trial with a 4-billion-parameter model (`qwen3:4b`), it built a one-function ticket and fixed its own failing test, but never wrote its reviews where Ash asked, so Ash opened a draft for a person.

`endpoint` also works under a role, and `ash doctor` checks that the server answers and offers the model.

A role that names a different provider takes neither the model nor the version set in `agent`. `version` pins an agent's version; otherwise Ash installs the one it is tested with.

### Claude cloud sessions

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

### Who Ash listens to

Anyone can comment on a public repository, so Ash acts only on what people who can write to the project say. Everything else stays on the ticket or pull request, but never reaches an agent, and the log says whose comments were left out.

- **Comments.** Replies on tickets, pull request comments, reviews and comments on lines count only from people with write access, and from Ash itself. This covers the planner, the builder, the reviewers and learning from reviews. Other apps' comments, such as a review bot's, don't count unless the app has write access.
- **Starting work.** `ash serve` starts a ticket only if the person who last added `ash:go` can write to the project.
- **The ticket's text.** Adding `ash:go` says you have read the ticket. If someone without write access wrote it or changes it after that, `ash serve` leaves it alone until you add `ash:go` again. Read such a ticket's source, not only how it looks: Markdown can hide text.
- **By hand.** `ash run` takes your word for the ticket, as `ash:go` does. It still leaves out other people's comments.
- **Forks.** Ash never takes a pull request from a fork for one of its own.

| Tracker or code host | Who can write                                                                                            |
| -------------------- | -------------------------------------------------------------------------------------------------------- |
| GitHub               | People with the write, maintain or admin role. Triage isn't enough                                       |
| GitLab               | Active members with the Developer role or above                                                          |
| Linear               | Active people in the workspace, guests included. Not apps, or comments that come in from another service |

Ash looks access up as it works, so a change takes effect within five minutes. If it can't find out, it stops rather than guess.

### The control plane

`ash serve` runs the workflow without anyone typing `ash run`. Every 30 seconds it reads each project's tracker and forge and:

- **Claims** each open ticket labelled `ash:go` by [someone who can write](#who-ash-listens-to) that isn't blocked or an epic, and each ticket whose pull request has merge conflicts. A claim is a row in a local SQLite database (`~/.ash/ash.db`) that allows one active run per ticket, so a ticket can never run twice at once.
- **Starts** claimed tickets oldest first, never more than `--max-runs` at once (default 2). Each run moves the ticket on by one phase, as `ash run` does.
- **Learns** from each of Ash's pull requests once people merge or close it, as above. It takes one of the `--max-runs` places, and shows in the ledger as `owner/name!71`.
- **Records** every run in a ledger from real clocks and outcomes. `ash ledger` prints it.
- **Tidies** labels that no longer match what is happening: a "working" label with no run, "PR open" when the pull request was closed, and Ash's labels on closed tickets. A ticket whose run failed loses `ash:go`, so it isn't retried in a loop.
- **Redraws** an epic's dependency tree when one of its tickets finishes, and every few minutes. A ticket waiting on a blocker starts by itself once the blocker closes, if it has `ash:go`.

**Usage guard.** On a Claude subscription, Claude Code reports how much of your weekly and 5-hour limits is spent, and `ash serve` keeps the latest reading after each agent. Once 90% of the weekly limit is spent, Ash stops starting tickets until it resets. `--pause-at 80` changes the threshold, and `--pause-at off` turns the guard off. If any limit runs out, including the 5-hour one, Ash waits for that to reset too, because a ticket started then would only fail. Running tickets carry on. Queued ones keep their place and are labelled `ash:paused`, and start by themselves after the reset. A ticket that fails because the limit ran out needs `ash:go` again, which queues it with the rest.

`ash ledger` shows each run's cost at API prices (a subscription isn't charged it), how much of the week was spent when it ended, and when the limits reset. The guard knows only what Ash's own agents last reported: it doesn't see your other Claude use until the next one runs. A pause holds every project `ash serve` watches. Claude cloud sessions, API keys and other agents report no limits, and `ash run` ignores the guard.

**Status page.** While `ash serve` runs, open <http://127.0.0.1:4274> to see what is waiting for you, what is running and its latest step, what hasn't started and why, recent outcomes, and your usage limits. It reloads itself every 10 seconds and is read-only: you still act on the ticket or pull request it links to. `--status-port 5000` moves it, and `--status-port off` turns it off. If the port is taken, for example by a second `ash serve`, Ash logs that and carries on without the page.

The page names private tickets and has no sign-in, so it only answers on the machine that runs Ash. Anyone who can use that machine can open it, and so could a worker you have given an open network (`egress.mode: off` or `log`) on a runtime that lets containers reach the host. To see a server's page, tunnel to it with `ssh -L 4274:127.0.0.1:4274 your-server` rather than publishing it. In the container image it stays inside the container unless you run that with `--network host`.

**Webhooks and a GitHub App.** With `--webhook-port 8080` and `ASH_WEBHOOK_SECRET` set, `ash serve` also listens for GitHub webhooks. A signed delivery about issues, comments, pull requests or reviews on a watched repository wakes the next poll at once. Repeats, other repositories and Ash's own events are ignored, and polling slows to every 5 minutes as a backstop. A webhook only makes Ash look sooner: what it does always comes from reading GitHub. With `ASH_GITHUB_APP_ID` and `ASH_GITHUB_APP_PRIVATE_KEY_FILE` set, Ash signs in as that GitHub App instead of with a personal token. It uses hour-long installation tokens, refreshed as they run out, for both the API and git, so its comments and pushes come from the App's bot. The App needs read and write access to Issues, Pull requests and Contents, and the Issues, Issue comment, Pull request, Pull request review and Pull request review comment events.

Ctrl-C stops claiming new work and waits for runs in progress to finish; a second Ctrl-C stops at once, and the next start marks those runs abandoned. Runs start in their own process group, so Ctrl-C doesn't reach them.

### Dependency trees

Work is organised as epics with sub-issues, linked by GitHub's "blocked by" relationships. `ash tree` shows the tickets in rounds, each ticket's status, the longest chain, and the most agents that can work at once (the widest set of tickets where none depends on another). With `--update` it writes a Mermaid diagram into the epic's description between `<!-- ash:tree:start -->` and `<!-- ash:tree:end -->`, which GitHub draws in place.

### The sandbox

[`sandbox/pantry/scenario.yml`](sandbox/pantry/scenario.yml) describes an epic and its tickets for [`steview/ash-sandbox`](https://github.com/steview/ash-sandbox), a rehearsal repository with a small Rust and Axum API. `ash sandbox reset` puts that repository back to its start: it closes pull requests and issues, resets `main` to the `baseline` tag, deletes every other branch, recreates the epic and tickets with their links, draws the tree, then checks the result.

It only runs on a repository with the `ash-sandbox` topic, and only with `--yes`. `--tickets-only` recreates the issues and leaves the code alone.

## Development

`pnpm check` runs type checking, ESLint, Prettier and the tests. CI runs the same on every pull request.

## Licence

[Apache 2.0](LICENSE).

## Releasing

Set `version` in `package.json`, merge, then push a matching tag such as `v0.1.0`. The release workflow checks, builds and publishes `@steview/ash` to npm with npm trusted publishing, so no npm token is stored anywhere. Set it up once on npmjs.com, under the package's settings: a trusted publisher for GitHub Actions, repository `steview/ash`, workflow `release.yml`. npm only offers that for a package that exists, so the very first version is published by hand with `npm publish --access public`, then builds `Containerfile` and pushes `ghcr.io/steview/ash:<version>` and `:latest` with the workflow's own token. The image runs the control plane against the host's Docker. Workers are the host's containers, so Ash's folder must have the same path inside and out: `docker run -v /var/run/docker.sock:/var/run/docker.sock -v /srv/ash:/srv/ash -e ASH_HOME=/srv/ash ghcr.io/steview/ash serve --repo owner/name`.
