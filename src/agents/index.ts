import type { Config } from "../project/config.js";
import { claudeCode } from "./claude-code.js";
import { scriptAgent } from "./script.js";
import type { AgentProvider } from "./types.js";

export function agentFor(config: Config): AgentProvider {
  switch (config.agent.provider) {
    case "claude-code":
      return claudeCode(config.agent.version);
    case "script":
      if (!config.agent.script) throw new Error("agent.script must be set for the script agent");
      return scriptAgent(config.agent.script);
  }
}
