export type StopReason =
  | "end_turn"
  | "max_tokens"
  | "stop_sequence"
  | "tool_use"
  | "pause_turn"
  | "refusal"
  | "model_context_window_exceeded";

export type StreamEvent = {
  type: string;
  index?: number;
  delta?: {
    type?: string;
    text?: string;
    partial_json?: string;
    thinking?: string;
    signature?: string;
    stop_reason?: StopReason | null;
    stop_sequence?: string | null;
  };
  message?: { id?: string; role?: string; content?: unknown[] };
  content_block?: { type?: string; name?: string; id?: string };
  usage?: { input_tokens?: number; output_tokens?: number };
};

export type StopOutcome =
  | { action: "complete"; description: string }
  | { action: "continue"; description: string }
  | { action: "truncated"; description: string }
  | { action: "execute_tools"; description: string }
  | { action: "stopped"; description: string }
  | { action: "refused"; description: string }
  | { action: "unknown"; description: string; stopReason: string };

export interface MessageRequest {
  model: string;
  max_tokens: number;
  messages: Array<{ role: "user" | "assistant"; content: string }>;
  stream?: boolean;
}

export interface ClientRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  idempotencyKey?: string;
  headers?: Record<string, string>;
}

export type StreamResponse = StreamEvent[] | AsyncIterable<StreamEvent>;

export interface MockableMessagesClient<T = unknown> {
  create(request: MessageRequest, options?: ClientRequestOptions): Promise<T>;
}
