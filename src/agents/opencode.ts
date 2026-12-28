import { formatOpenCodeLine, openCodeFailure } from "./opencode-stream.js";
import { npmAgentLayer } from "./npm.js";
import type { Endpoint } from "../project/config.js";
import { endpointHost, fromContainer } from "./endpoint.js";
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

/** The project's own model server, as OpenCode's settings name it. */
const OWN = "endpoint";

/** Holds the key for the project's own model server, if it wants one. */
export const ENDPOINT_KEY_ENV = "ASH_ENDPOINT_API_KEY";

/** OpenCode's settings for a model server of the project's own. */
function endpointConfig(endpoint: Endpoint, model: string): object {
  return {
    ...CONFIG,
    providers: {
      [OWN]: {
        name: "Project endpoint",
        env: [ENDPOINT_KEY_ENV],
        package: "@opencode/ai/providers/openai-compatible",
        settings: {
          baseURL: fromContainer(endpoint.url),
          // A local model can take many minutes to read a long prompt. Ash's own time limit still applies.
          headerTimeout: false,
          chunkTimeout: false,
        },
        models: {
          [model]: {
            capabilities: { tools: true, input: ["text"], output: ["text"] },
            limit: { context: endpoint.context, output: Math.floor(endpoint.context / 4) },
          },
        },
      },
    },
  };
}

/** What is wrong with a model for OpenCode, or undefined if Ash can use it. */
export function openCodeModelProblem(
  model: string | undefined,
  endpoint?: Endpoint,
): string | undefined {
  if (endpoint)
    return model ? undefined : `OpenCode needs a model: name one that ${endpoint.url} offers`;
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
 * OpenCode 2, run headless against its own gateway or a model server of the
 * project's own. The gateway's free models need no account; OPENCODE_API_KEY, a
 * key from OpenCode's Console, opens the paid ones. OpenCode 1 can't use the
 * free models. With its own server, a project sends OpenCode's gateway nothing.
 */
export function openCode(
  version: string,
  model: string | undefined,
  endpoint?: Endpoint,
): AgentProvider {
  const problem = openCodeModelProblem(model, endpoint);
  const keyEnv = endpoint ? ENDPOINT_KEY_ENV : "OPENCODE_API_KEY";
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
      `${endpoint ? `${OWN}/` : ""}${named ?? model ?? ""}`,
      // OpenCode starts a session with this id, or carries on the one that has it.
      ...(session ? ["--session", `ses_${session.id.replace(/-/g, "")}`] : []),
      `Read ${promptPath} and do exactly what it says.`,
    ],
    credentials: (env): Record<string, string> => {
      const key = env[keyEnv];
      return key ? { [keyEnv]: key } : {};
    },
    formatLine: formatOpenCodeLine,
    // OpenCode's output doesn't name the model, so Ash records the one it asked for.
    modelUsed: () => undefined,
    failure: openCodeFailure,
    // The gateway and the list of models it offers, or only the project's own server.
    hosts: endpoint ? [endpointHost(endpoint.url)] : ["opencode.ai", "models.opencode.ai"],
    quietEnv: {
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      ...(endpoint ? { OPENCODE_DISABLE_MODELS_FETCH: "1" } : {}),
      OPENCODE_CONFIG_CONTENT: JSON.stringify(
        endpoint ? endpointConfig(endpoint, model ?? "") : CONFIG,
      ),
    },
  };
}
