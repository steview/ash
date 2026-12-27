import { formatOpenCodeLine, openCodeFailure } from "./opencode-stream.js";
import { npmAgentLayer } from "./npm.js";
import type { AgentProvider } from "./types.js";

/** Models on OpenCode's own gateway are named `opencode/<model>`. */
const GATEWAY = "opencode/";

/**
 * The gateway's free models whose providers keep nothing and don't train on
 * what they're sent, from https://opencode.ai/docs/zen on 2026-12-27. Its
 * other free models may keep or learn from the code they see.
 */
const FREE_ZERO_RETENTION = ["opencode/deepseek-v4.1-flash-free", "opencode/hy4-flash-free"];

/** OpenCode's helper agents can pick a model of their own, so Ash turns them off. */
const CONFIG = { permissions: [{ action: "subagent", resource: "*", effect: "deny" }] };

/** What is wrong with a model for OpenCode, or undefined if Ash can use it. */
export function openCodeModelProblem(model: string | undefined): string | undefined {
  const example = `such as ${FREE_ZERO_RETENTION[0] ?? ""}`;
  // Left to choose, OpenCode may pick a free model that keeps the code it is shown.
  if (!model) return `OpenCode needs a model, ${example}`;
  if (!model.startsWith(GATEWAY) || model.length === GATEWAY.length)
    return `OpenCode model "${model}" isn't on OpenCode's gateway: name one as opencode/<model>, ${example}`;
  return undefined;
}

/** Whether a gateway model is free and not known to keep nothing. */
export function mayKeepCode(model: string): boolean {
  const free = model.endsWith("-free") || model === "opencode/big-pickle";
  return free && !FREE_ZERO_RETENTION.includes(model);
}

/**
 * OpenCode 2, run headless against its own gateway. The gateway's free models
 * need no account; OPENCODE_API_KEY, a key from OpenCode's Console, opens the
 * paid ones. OpenCode 1 can't use the free models.
 */
export function openCode(version: string, model: string | undefined): AgentProvider {
  const problem = openCodeModelProblem(model);
  if (problem) throw new Error(`${problem}. Set "model" beside "provider" in .ash/config.yml.`);
  return {
    name: "opencode",
    imageLayer: () => npmAgentLayer(`@opencode/cli@${version}`),
    command: ({ promptPath, model: named, session }) => [
      "opencode",
      "run",
      // A server of its own, which ends with the run, not OpenCode's background service.
      "--standalone",
      "--auto",
      "--format",
      "json",
      // Without a title, OpenCode sends the prompt to a second model to name the session.
      "--title",
      "Ash",
      "--model",
      named ?? model ?? "",
      // OpenCode starts a session with this id, or carries on the one that has it.
      ...(session ? ["--session", `ses_${session.id.replace(/-/g, "")}`] : []),
      `Read ${promptPath} and do exactly what it says.`,
    ],
    credentials: (env): Record<string, string> =>
      env.OPENCODE_API_KEY ? { OPENCODE_API_KEY: env.OPENCODE_API_KEY } : {},
    formatLine: formatOpenCodeLine,
    // OpenCode's output doesn't name the model, so Ash records the one it asked for.
    modelUsed: () => undefined,
    failure: openCodeFailure,
    // The gateway, and the list of models it offers.
    hosts: ["opencode.ai", "models.opencode.ai"],
    quietEnv: { OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_CONFIG_CONTENT: JSON.stringify(CONFIG) },
  };
}
