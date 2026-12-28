import type { AgentUsage } from "./usage.js";

/** One call of a coding agent. */
export interface AgentInvocation {
  /** A Markdown file inside the worker holding the instructions. */
  readonly promptPath: string;
  /** The model, in the agent's own naming. Unset means the agent's default. */
  readonly model?: string | undefined;
  /** Start a named session, or carry on an earlier one, where the agent supports it. */
  readonly session?: { readonly id: string; readonly resume: boolean } | undefined;
}

/**
 * How Ash talks to a coding agent. Ash never relies on an agent's special
 * features: it installs the agent, hands it a Markdown prompt, and waits.
 */
export interface AgentProvider {
  readonly name: string;
  /** Containerfile lines that install the agent on top of the stack image. */
  imageLayer(): string;
  /** The command the worker runs. */
  command(invocation: AgentInvocation): string[];
  /** Environment the agent needs to sign in, taken from Ash's own environment. */
  credentials(env: NodeJS.ProcessEnv): Record<string, string>;
  /** Turns one line of the agent's output into a readable line, or undefined to hide it. */
  formatLine(line: string): string | undefined;
  /** The model the agent reports using, read from its whole output, if it says. */
  modelUsed(output: string): string | undefined;
  /**
   * Why the agent gave up, if it exited with an error it reported, such as a
   * usage limit or a connection it couldn't make. Ash then fails the run
   * instead of judging unfinished work.
   */
  failure?(output: string): string | undefined;
  /** What the call used, and how much of the subscription's limits is spent, if the agent says. */
  usage?(output: string): AgentUsage | undefined;
  /** Hosts the agent itself must reach, for Ash's egress allowlist. */
  readonly hosts: readonly string[];
  /** Environment that stops the agent's optional network traffic, such as telemetry. */
  readonly quietEnv: Readonly<Record<string, string>>;
}
