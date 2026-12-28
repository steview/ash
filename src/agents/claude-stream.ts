import { short } from "./text.js";
import type { AgentUsage, UsageLimit } from "./usage.js";

/**
 * Claude Code's `--output-format stream-json` prints one JSON event per line.
 * These helpers turn that into short, readable progress lines.
 */

interface ContentBlock {
  type?: string;
  text?: string;
  name?: string;
  input?: Record<string, unknown>;
  is_error?: boolean;
}

interface StreamEvent {
  type?: string;
  subtype?: string;
  model?: string;
  message?: { content?: ContentBlock[] | string };
  duration_ms?: number;
  num_turns?: number;
  is_error?: boolean;
  /** On a result: the agent's last words, or the API error that stopped it. */
  result?: string;
  /** On a result that isn't an API error, such as too many turns. */
  errors?: string[];
  /** On a result: what this call used. The totals beside it include the session's earlier calls. */
  model_usage_since_last_result?: Record<string, { costUSD?: number }>;
  rate_limit_info?: RateLimitInfo;
}

/**
 * On a `rate_limit_event`, sent only on a subscription. `unifiedWindows` has
 * every window on every event; the other fields describe only the one closest
 * to its limit, and give `utilization` only near it. Times are in seconds.
 */
interface RateLimitInfo {
  status?: string;
  rateLimitType?: string;
  resetsAt?: number;
  utilization?: number;
  unifiedWindows?: Record<
    string,
    { utilization?: number; resetsAt?: number; status?: string } | undefined
  >;
}

function parse(line: string): StreamEvent | undefined {
  if (!line.trim().startsWith("{")) return undefined;
  try {
    return JSON.parse(line) as StreamEvent;
  } catch {
    return undefined;
  }
}

function describeTool(block: ContentBlock): string {
  const input = block.input ?? {};
  const str = (key: string): string => {
    const v = input[key];
    return typeof v === "string" ? v : "";
  };
  switch (block.name) {
    case "Bash":
      return `$ ${short(str("command"))}`;
    case "Read":
    case "Write":
    case "Edit":
    case "MultiEdit":
      return `${block.name} ${str("file_path")}`;
    case "Grep":
    case "Glob":
      return `${block.name} ${short(str("pattern"))}`;
    case "TodoWrite":
      return "Updated its to-do list";
    default:
      return block.name ?? "tool";
  }
}

export function formatClaudeLine(line: string): string | undefined {
  const event = parse(line);
  if (!event) return line.trim() ? short(line) : undefined;
  if (event.type === "system" && event.subtype === "init") {
    return `started${event.model ? ` (${event.model})` : ""}`;
  }
  if (event.type === "assistant" && Array.isArray(event.message?.content)) {
    const parts = event.message.content
      .map((b) => {
        if (b.type === "text" && b.text?.trim()) return short(b.text);
        if (b.type === "tool_use") return `→ ${describeTool(b)}`;
        return undefined;
      })
      .filter((p): p is string => p !== undefined);
    return parts.length ? parts.join("\n") : undefined;
  }
  if (event.type === "result") {
    const secs = event.duration_ms ? Math.round(event.duration_ms / 1000) : undefined;
    const turns = event.num_turns === undefined ? "" : `, ${String(event.num_turns)} turns`;
    return `${event.is_error ? "finished with an error" : "finished"}${
      secs === undefined ? "" : ` in ${String(secs)}s`
    }${turns}`;
  }
  return undefined;
}

export function claudeModelUsed(output: string): string | undefined {
  for (const line of output.split("\n")) {
    const event = parse(line);
    if (event?.type === "system" && event.subtype === "init" && event.model) return event.model;
  }
  return undefined;
}

/** The error Claude Code finished with, such as an API or connection error, if it did. */
export function claudeFailure(output: string): string | undefined {
  const result = output
    .split("\n")
    .map(parse)
    .findLast((event) => event?.type === "result");
  if (!result?.is_error) return undefined;
  const why = result.result?.trim() ? result.result : result.errors?.join("; ");
  return short(why?.trim() ? why : (result.subtype ?? "unknown error"));
}

/** What this call used, and the latest state of each of the subscription's limits. */
export function claudeUsage(output: string): AgentUsage | undefined {
  let costUsd: number | null = null;
  const limits = new Map<string, UsageLimit>();
  const note = (name: string, used?: number, resetsAt?: number, status?: string): void => {
    // Paid extra usage has its own limit, which isn't the subscription's.
    if (name === "overage" || !resetsAt) return;
    const exhausted = status === "rejected";
    if (used === undefined && !exhausted) return;
    limits.set(name, {
      name,
      used: used ?? 1,
      exhausted,
      resetsAt: new Date(resetsAt * 1000).toISOString(),
    });
  };
  for (const line of output.split("\n")) {
    const event = parse(line);
    if (event?.type === "result" && event.model_usage_since_last_result) {
      for (const m of Object.values(event.model_usage_since_last_result)) {
        costUsd = (costUsd ?? 0) + (m.costUSD ?? 0);
      }
    }
    const info = event?.type === "rate_limit_event" ? event.rate_limit_info : undefined;
    if (!info) continue;
    for (const [name, w] of Object.entries(info.unifiedWindows ?? {})) {
      note(name, w?.utilization, w?.resetsAt, w?.status);
    }
    // A limit the windows leave out, such as one model's own weekly limit.
    if (info.rateLimitType && !info.unifiedWindows?.[info.rateLimitType]) {
      note(info.rateLimitType, info.utilization, info.resetsAt, info.status);
    }
  }
  return costUsd === null && !limits.size ? undefined : { costUsd, limits: [...limits.values()] };
}
