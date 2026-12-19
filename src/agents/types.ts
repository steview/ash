/**
 * How Ash talks to a coding agent. Ash never relies on an agent's special
 * features: it installs the agent, hands it a Markdown prompt, and waits.
 */
export interface AgentProvider {
  readonly name: string;
  /** Containerfile lines that install the agent on top of the stack image. */
  imageLayer(): string;
  /** The command the worker runs. The prompt is a Markdown file at `promptPath`. */
  command(opts: { promptPath: string; model?: string | undefined }): string[];
  /** Environment the agent needs to sign in, taken from Ash's own environment. */
  credentials(env: NodeJS.ProcessEnv): Record<string, string>;
}
