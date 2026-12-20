import type { AgentProvider } from "./types.js";

/**
 * A stand-in for a coding agent that runs a fixed shell command. It costs
 * nothing, so it is how Ash tests its own pipeline end to end. The command
 * sees ASH_PROMPT, the path of the prompt it was given.
 */
export function scriptAgent(script: string): AgentProvider {
  return {
    name: "script",
    imageLayer: () => "",
    command: ({ promptPath }) => [
      "sh",
      "-c",
      `ASH_PROMPT=${promptPath}; export ASH_PROMPT; ${script}`,
    ],
    credentials: () => ({}),
    formatLine: (line) => (line.trim() ? line : undefined),
    modelUsed: () => undefined,
    hosts: [],
    quietEnv: {},
  };
}
