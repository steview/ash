import type { AgentProvider } from "./types.js";

/**
 * A stand-in for a coding agent that runs a fixed shell command. It costs
 * nothing, so it is how Ash tests its own pipeline end to end.
 */
export function scriptAgent(script: string): AgentProvider {
  return {
    name: "script",
    imageLayer: () => "",
    command: () => ["sh", "-c", script],
    credentials: () => ({}),
  };
}
