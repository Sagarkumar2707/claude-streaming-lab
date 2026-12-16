import type { StopOutcome, StopReason, StreamEvent } from "./types";

const KNOWN_STOP_REASONS: StopReason[] = [
  "end_turn",
  "max_tokens",
  "stop_sequence",
  "tool_use",
  "pause_turn",
  "refusal",
  "model_context_window_exceeded",
];

export function handleStopReason(reason: string | null | undefined): StopOutcome {
  switch (reason) {
    case "end_turn":
      return { action: "complete", description: "Claude completed its response." };
    case "max_tokens":
      return { action: "truncated", description: "Output token limit reached; increase max_tokens or continue deliberately." };
    case "stop_sequence":
      return { action: "stopped", description: "A configured stop sequence was reached." };
    case "tool_use":
      return { action: "execute_tools", description: "Execute the requested tool calls and send tool results back to Claude." };
    case "pause_turn":
      return { action: "continue", description: "The server-tool turn was paused; send the assistant content back to continue." };
    case "refusal":
      return { action: "refused", description: "Claude refused the request; inspect refusal details or apply fallback policy." };
    case "model_context_window_exceeded":
      return { action: "truncated", description: "The model context window was exceeded; reduce or summarize context." };
    default:
      return { action: "unknown", description: "Unrecognized stop reason; handle safely and review the API update.", stopReason: reason ?? "missing" };
  }
}

export interface ProcessedStream {
  text: string;
  thinking: string;
  stopReason: string | null;
  stopOutcome: StopOutcome;
  eventsSeen: number;
  unknownEvents: string[];
  toolInputJson: Record<number, string>;
  parsedToolInputs: Record<number, unknown>;
  usage?: { input_tokens?: number; output_tokens?: number };
}

/**
 * Processes a recorded list of SSE event payloads. It does not make network calls
 * or execute tools; it returns tool input for the caller to validate and execute.
 */
export function processRecordedStream(events: StreamEvent[]): ProcessedStream {
  let text = "";
  let thinking = "";
  let stopReason: string | null = null;
  let usage: ProcessedStream["usage"];
  const unknownEvents: string[] = [];
  const toolInputJson: Record<number, string> = {};
  const parsedToolInputs: Record<number, unknown> = {};

  for (const event of events) {
    switch (event.type) {
      case "message_start":
      case "content_block_start":
      case "content_block_stop":
      case "message_stop":
      case "ping":
        break;
      case "content_block_delta": {
        const index = event.index ?? 0;
        switch (event.delta?.type) {
          case "text_delta":
            text += event.delta.text ?? "";
            break;
          case "input_json_delta":
            toolInputJson[index] = (toolInputJson[index] ?? "") + (event.delta.partial_json ?? "");
            break;
          case "thinking_delta":
            thinking += event.delta.thinking ?? "";
            break;
          case "signature_delta":
            // Signature is retained by the real SDK accumulator; this lab only tracks visible content.
            break;
          default:
            unknownEvents.push(`content_block_delta:${event.delta?.type ?? "missing"}`);
        }
        break;
      }
      case "message_delta":
        stopReason = event.delta?.stop_reason ?? stopReason;
        usage = event.usage ?? usage;
        break;
      default:
        unknownEvents.push(event.type);
    }
  }

  for (const [index, raw] of Object.entries(toolInputJson)) {
    try {
      parsedToolInputs[Number(index)] = JSON.parse(raw);
    } catch {
      // Keep raw partial JSON available; malformed/incomplete input must not be executed.
    }
  }

  return {
    text,
    thinking,
    stopReason,
    stopOutcome: handleStopReason(stopReason),
    eventsSeen: events.length,
    unknownEvents,
    toolInputJson,
    parsedToolInputs,
    usage,
  };
}

export { KNOWN_STOP_REASONS };
