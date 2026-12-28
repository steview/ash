# Coding agents

Claude Code is the default. `agent` in `.ash/config.yml` changes it for every role, and `roles` for one, so one agent can build and another review:

```yaml
agent: { provider: opencode, model: opencode/deepseek-v4.1-flash-free }
roles:
  correctness_review: { provider: claude-code, model: opus }
```

**OpenCode.** Ash installs [OpenCode](https://opencode.ai) 2 and runs it against OpenCode's own gateway, where a model is named `opencode/<model>`, or against [your own model server](#your-own-model-server). It has taken one small ticket from start to draft pull request on a local model, but hasn't yet done a whole ticket on the gateway. The gateway has free models that need no account; `OPENCODE_API_KEY`, a key from its Console, opens the paid ones. Ash insists on a named model, because some of the free ones keep or train on the code they are sent. [OpenCode's list](https://opencode.ai/docs/zen) says which, and `ash doctor` warns about them. Ash also turns off OpenCode's helper agents, which could pick a different model. On 27 December 2026, `deepseek-v4.1-flash-free` and `hy4-flash-free` were the ones stated to keep nothing. Free models come and go, and share a usage limit OpenCode doesn't publish. If OpenCode stops on that limit, the run fails and says so on the ticket; add `ash:go` to try again later.

## Your own model server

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

## Signing in to Claude Code

Claude Code signs in with `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`, for your own subscription) or `ANTHROPIC_API_KEY`. Credentials are passed to the container by name, never on a command line.
