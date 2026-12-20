import { claudeModelUsed, formatClaudeLine } from "./claude-stream.js";
import type { AgentProvider } from "./types.js";

/**
 * Claude Code, run headless. It signs in with a subscription token from
 * `claude setup-token` (CLAUDE_CODE_OAUTH_TOKEN) or an API key. The binary is
 * installed unmodified from npm.
 */
export function claudeCode(version: string): AgentProvider {
  return {
    name: "claude-code",
    imageLayer: () =>
      [
        "COPY --from=docker.io/library/node:24-trixie-slim /usr/local/bin/node /usr/local/bin/node",
        "COPY --from=docker.io/library/node:24-trixie-slim /usr/local/lib/node_modules /usr/local/lib/node_modules",
        "RUN ln -sf ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \\",
        `  && npm install --global @anthropic-ai/claude-code@${version} \\`,
        "  && npm cache clean --force",
      ].join("\n"),
    command: ({ promptPath, model, session }) => [
      "claude",
      "--print",
      "--dangerously-skip-permissions",
      "--output-format",
      "stream-json",
      "--verbose",
      ...(model ? ["--model", model] : []),
      ...(session ? [session.resume ? "--resume" : "--session-id", session.id] : []),
      `Read ${promptPath} and do exactly what it says.`,
    ],
    credentials: (env) => {
      if (env.CLAUDE_CODE_OAUTH_TOKEN) {
        return { CLAUDE_CODE_OAUTH_TOKEN: env.CLAUDE_CODE_OAUTH_TOKEN };
      }
      if (env.ANTHROPIC_API_KEY) return { ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY };
      throw new Error(
        "Claude Code needs credentials: run `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN, " +
          "or set ANTHROPIC_API_KEY.",
      );
    },
    formatLine: formatClaudeLine,
    modelUsed: claudeModelUsed,
    // The API, and sign-in for subscription tokens. See Claude Code's network-config docs.
    hosts: ["api.anthropic.com", "platform.claude.com", "claude.ai"],
    quietEnv: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
  };
}
