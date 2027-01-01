# Running in Daytona

With `sandbox: daytona`, each run gets a machine of its own in [Daytona](https://www.daytona.com), a service that rents out sandboxes, and the machine is deleted when the run ends. Any agent and any stack works there, because the machine runs Docker and Ash uses that as it would your own: the same `.ash/Containerfile`, services, private network, egress proxy and scanners. The machine that runs Ash needs only Node and git.

Ash itself stays where it is. It decides what runs, holds your code host's and tracker's sign-ins, and does every push, comment and pull request from there.

## Set it up

1. At [app.daytona.com](https://app.daytona.com), create an API key with these permissions and no others: `write:sandboxes`, `delete:sandboxes`, `write:images`, `write:secrets` and `delete:secrets`.
2. Save it as `DAYTONA_API_KEY` in `~/.ash/secrets.env`, next to the agent's own sign-in, such as `CLAUDE_CODE_OAUTH_TOKEN`.
3. Set `sandbox: daytona` in `.ash/config.yml`, then run `ash doctor`. It checks the key and its permissions.

```yaml
sandbox: daytona
daytona:
  cores: 2 # the most a run may use. One of Daytona's cores is two virtual processors
  memory_gb: 8
```

Daytona charges for the processor time and memory a machine uses, and for a part of them as long as it is up: see [its prices](https://www.daytona.com/pricing).

## What goes to Daytona

| What                                                   | How it gets there                                            | When it goes                        |
| ------------------------------------------------------ | ------------------------------------------------------------ | ----------------------------------- |
| The code, with its git history                         | Copied to the machine                                        | With the machine, when the run ends |
| The ticket, the plan and the agent's conversation      | Copied there, or made there                                  | With the machine                    |
| The agent's sign-in, such as a Claude token            | Stored as a Daytona secret. The machine gets only a stand-in | Deleted when the run ends           |
| Your code host's and tracker's tokens, and the API key | They don't                                                   |                                     |

**The agent's sign-in.** Nothing in the machine can read the real value: not the agent, nor the project's code. It sees a stand-in, and Daytona's own proxy puts the value in on the way out, only in HTTPS requests to the agent's own hosts. For that, Daytona opens all HTTPS traffic that leaves the machine from the moment it has a secret, so Daytona can see what the agent sends and receives. Ash fetches images and builds everything first, and only then adds the secret. An agent without a sign-in, such as OpenCode with a free model, needs no secret, and then Daytona opens nothing.

**If a run is cut off.** Daytona deletes the machine by itself after 30 minutes in which nothing happens there, and after 12 hours whatever happens. The next run of the same ticket deletes what the last one left, and any run deletes Ash's secrets that are more than 13 hours old. `ash doctor` lists what is there.

**Whose subscription.** Anthropic's [terms for Claude Code](https://code.claude.com/docs/en/legal-and-compliance) let you run it with your own subscription on a machine a platform hosts. They don't let anyone run a service on other people's subscriptions. So use your own token for your own work, and an API key for anything more.

## Network

[The allowlist](sandbox-and-network.md#network) works as it does on your machine, and is enforced by Ash's own proxy inside the Daytona machine. Workers can't reach the machine itself either, which has services of its own. With `egress.mode: off` neither is true, so leave it on.

What isn't held to the allowlist, there as here, is building the image and pulling the services, whose files come from the base branch.

## Good to know

- Images are built anew in every run, and `caches` start empty, because the machine does.
- The machine usually has an x86-64 processor, whatever yours has. An image that exists only for Arm doesn't run there.
- Every image has to be public, because Ash doesn't send your registries' sign-ins there.
- A model server on your own machine can't be reached from there.
- With `ash run --no-pr`, the work is in the run folder's `commits.git`, on the ticket's branch, because the workspace is gone.
- If a run [carries on](running-a-ticket.md#when-a-code-host-or-tracker-cant-be-reached) from an earlier one, its finished work is kept, but the agent starts a new conversation.
- `ash plan` runs in Docker on your own machine for now.
