# Sandbox and network

## Runtimes

Ash drives Docker by default, which also covers OrbStack, Docker Desktop and Colima. Set `sandbox: podman` in `.ash/config.yml` to use Podman instead. Rootless Podman runs containers with `--userns=keep-id`, so files workers write still belong to you. On macOS and Windows, give the Podman machine enough memory for your project's build: the default 2 GB is too little for many compiled stacks (`podman machine set --memory 6144` with the machine stopped).

Set `sandbox: daytona` to run the same containers on [a machine in Daytona](daytona.md) instead of yours.

## Network

Workers run on a private network with no route out. The only way out is Ash's egress proxy, a small container running [`egress/proxy.js`](../egress/proxy.js), which lets through only the allowed hosts. Those are the agent's own (for Claude Code, `api.anthropic.com`, `platform.claude.com` and `claude.ai`; for OpenCode, `opencode.ai` and `models.opencode.ai`, or only [your own model server](coding-agents.md#your-own-model-server)), the common package registries and GitHub's download hosts, and anything in `egress.allow` in `.ash/config.yml` (`*.example.com` matches subdomains, and `example.com:8443` allows only that port). Services are reached directly. `egress.mode` is `enforce` by default. Set it to `log` to let everything through but list unlisted hosts, or to `off` to give workers the open network. Every decision is in the run folder's `logs/egress.log`, and the pull request's gate table says what was blocked.

On networks whose proxy inspects TLS, set `ASH_EXTRA_CA_CERT` to the proxy's certificate file.
