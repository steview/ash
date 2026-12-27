import { short } from "./text.js";

/**
 * OpenCode's `run --format json` prints one JSON event per line. This turns
 * each into a short, readable progress line.
 */
interface OpenCodeEvent {
  type?: string;
  attempt?: number;
  error?: { message?: string };
  part?: {
    text?: string;
    reason?: string;
    tool?: string;
    state?: { status?: string; input?: Record<string, unknown>; error?: string };
  };
}

function parse(line: string): OpenCodeEvent | undefined {
  if (!line.trim().startsWith("{")) return undefined;
  try {
    return JSON.parse(line) as OpenCodeEvent;
  } catch {
    return undefined;
  }
}

function describeTool(part: NonNullable<OpenCodeEvent["part"]>): string {
  const input = part.state?.input ?? {};
  if (part.tool === "shell" && typeof input.command === "string")
    return `$ ${short(input.command)}`;
  const target = [input.pattern, input.path, input.url, input.query, input.description].find(
    (v): v is string => typeof v === "string",
  );
  return `${part.tool ?? "tool"}${target ? ` ${short(target)}` : ""}`;
}

export function formatOpenCodeLine(line: string): string | undefined {
  if (!line.trim()) return undefined;
  const event = parse(line);
  if (!event) return short(line);
  const { part } = event;
  switch (event.type) {
    case "text":
      return part?.text?.trim() ? short(part.text) : undefined;
    case "tool_use": {
      if (!part) return undefined;
      const failed =
        part.state?.status === "error" ? ` (failed: ${short(part.state.error ?? "")})` : "";
      return `→ ${describeTool(part)}${failed}`;
    }
    case "step_finish":
      // Every step ends with one of these; "tool-calls" means another step follows.
      return part?.reason === "tool-calls" ? undefined : `finished (${part?.reason ?? "unknown"})`;
    case "retry":
      return `retrying (attempt ${String(event.attempt ?? "?")}): ${short(event.error?.message ?? "")}`;
    case "error":
      return `error: ${short(event.error?.message ?? "unknown")}`;
    default:
      return undefined;
  }
}

/** The last error OpenCode reported, which is why it stopped if it exited with one. */
export function openCodeFailure(output: string): string | undefined {
  const errors = output.split("\n").flatMap((line) => {
    const event = parse(line);
    return event?.type === "error" ? [short(event.error?.message ?? "unknown error")] : [];
  });
  return errors.at(-1);
}
