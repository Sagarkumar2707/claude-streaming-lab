import {
  buildAuthHeaders,
  loadConfig,
  toSafeConfig,
  type EnvSource,
  type HandlerConfig,
  type SafeHandlerConfig,
} from "./config";
import { executeWithRetry, type RetryAttemptInfo } from "./retry";
import type {
  MessageRequest,
  MockableMessagesClient,
  StopOutcome,
  StopReason,
  StreamEvent,
  StreamResponse,
} from "./types";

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

export interface HandlerRequest {
  messages: MessageRequest["messages"];
  model?: string;
  max_tokens?: number;
  stream?: boolean;
}

export interface HandlerOptions {
  config?: Partial<HandlerConfig>;
  env?: EnvSource;
  timeoutMs?: number;
  totalTimeoutMs?: number;
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  idempotencyKey?: string;
  generateIdempotencyKey?: () => string;
  signal?: AbortSignal;
  headers?: Record<string, string>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  shouldRetry?: (error: unknown) => boolean;
  onRetry?: (info: RetryAttemptInfo) => void;
}

export interface HandledStreamResult extends ProcessedStream {
  model: string;
  idempotencyKey: string;
  attempts: number;
  safeConfig: SafeHandlerConfig;
}

/** Collect either a recorded event array or an async stream of events into an array. */
export async function collectStreamEvents(
  response: StreamResponse,
  signal?: AbortSignal,
): Promise<StreamEvent[]> {
  if (Array.isArray(response)) {
    return response;
  }

  const events: StreamEvent[] = [];
  for await (const event of response) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error("Stream collection aborted.");
    }
    events.push(event);
  }
  return events;
}

function resolveHandlerConfig(options: HandlerOptions): HandlerConfig {
  return loadConfig(options.env, {
    ...options.config,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.totalTimeoutMs !== undefined ? { totalTimeoutMs: options.totalTimeoutMs } : {}),
    ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
    ...(options.baseDelayMs !== undefined ? { baseDelayMs: options.baseDelayMs } : {}),
    ...(options.maxDelayMs !== undefined ? { maxDelayMs: options.maxDelayMs } : {}),
  });
}

/**
 * Execute a Claude streaming message request with validated config/secrets,
 * per-attempt/total timeouts, and idempotent retries, then process the events.
 */
export async function handleMessageStream(
  client: MockableMessagesClient<StreamResponse>,
  request: HandlerRequest,
  options: HandlerOptions = {},
): Promise<HandledStreamResult> {
  const config = resolveHandlerConfig(options);
  const fullRequest: MessageRequest = {
    model: request.model ?? config.model,
    max_tokens: request.max_tokens ?? config.maxTokens,
    messages: request.messages,
    stream: request.stream ?? true,
  };
  const headers = buildAuthHeaders(config, options.headers);

  const execution = await executeWithRetry(
    async (requestOptions) => {
      const response = await client.create(fullRequest, requestOptions);
      return collectStreamEvents(response, requestOptions.signal);
    },
    {
      maxRetries: config.maxRetries,
      baseDelayMs: config.baseDelayMs,
      maxDelayMs: config.maxDelayMs,
      timeoutMs: config.timeoutMs,
      totalTimeoutMs: config.totalTimeoutMs,
      signal: options.signal,
      idempotencyKey: options.idempotencyKey,
      generateIdempotencyKey: options.generateIdempotencyKey,
      headers,
      secretsToRedact: [config.apiKey],
      sleep: options.sleep,
      now: options.now,
      shouldRetry: options.shouldRetry,
      onRetry: options.onRetry,
    },
  );

  const processed = processRecordedStream(execution.value);
  return {
    ...processed,
    model: fullRequest.model,
    idempotencyKey: execution.idempotencyKey,
    attempts: execution.attempts,
    safeConfig: toSafeConfig(config),
  };
}

/** Create a reusable stream handler bound to validated default configuration. */
export function createStreamHandler(defaultOptions: HandlerOptions = {}) {
  const validatedDefaultConfig = resolveHandlerConfig(defaultOptions);

  return {
    getSafeConfig(): SafeHandlerConfig {
      return toSafeConfig(validatedDefaultConfig);
    },
    handle(
      client: MockableMessagesClient<StreamResponse>,
      request: HandlerRequest,
      overrides: HandlerOptions = {},
    ): Promise<HandledStreamResult> {
      return handleMessageStream(client, request, {
        ...defaultOptions,
        ...overrides,
        config: {
          ...validatedDefaultConfig,
          ...overrides.config,
        },
        headers: {
          ...defaultOptions.headers,
          ...overrides.headers,
        },
      });
    },
  };
}

export { KNOWN_STOP_REASONS };
