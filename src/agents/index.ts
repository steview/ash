import type { AgentSettings } from "../project/config.js";
import { claudeCode } from "./claude-code.js";
import { scriptAgent } from "./script.js";
import type { AgentProvider } from "./types.js";

export function agentFor(settings: AgentSettings): AgentProvider {
  switch (settings.provider) {
    case "claude-code":
      return claudeCode(settings.version);
    case "script":
      if (!settings.script) throw new Error("the script agent needs a script");
      return scriptAgent(settings.script);
  }
}
