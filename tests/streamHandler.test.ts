import { describe, expect, it, vi } from "vitest";
import { ConfigError } from "../src/config";
import { TimeoutError } from "../src/retry";
import {
  createStreamHandler,
  handleMessageStream,
  handleStopReason,
  processRecordedStream,
} from "../src/streamHandler";
import { sampleTextStream, sampleToolStream } from "../src/sampleEvents";
import type { ClientRequestOptions, MessageRequest, StreamEvent } from "../src/types";

describe("recorded stream handler", () => {
  it("combines text deltas and reads the final stop reason", () => {
    const result = processRecordedStream(sampleTextStream);
    expect(result.text).toBe("Hello there!");
    expect(result.stopReason).toBe("end_turn");
    expect(result.stopOutcome.action).toBe("complete");
    expect(result.usage?.output_tokens).toBe(4);
  });

  it("collects partial tool JSON and parses it only when complete", () => {
    const result = processRecordedStream(sampleToolStream);
    expect(result.stopOutcome.action).toBe("execute_tools");
    expect(result.parsedToolInputs[1]).toEqual({ city: "Ahmedabad" });
  });

  it.each([
    ["end_turn", "complete"],
    ["max_tokens", "truncated"],
    ["stop_sequence", "stopped"],
    ["tool_use", "execute_tools"],
    ["pause_turn", "continue"],
    ["refusal", "refused"],
    ["model_context_window_exceeded", "truncated"],
  ] as const)("handles stop_reason %s", (reason, expectedAction) => {
    expect(handleStopReason(reason).action).toBe(expectedAction);
  });

  it("does not throw on unknown event types or unknown stop reasons", () => {
    const result = processRecordedStream([
      { type: "future_event_type" },
      { type: "message_delta", delta: { stop_reason: "future_stop_reason" as never } },
    ]);
    expect(result.unknownEvents).toContain("future_event_type");
    expect(result.stopOutcome.action).toBe("unknown");
  });
});

describe("handleMessageStream with mocked client", () => {
  const secret = "sk-ant-api03-test-secret-key-4321";
  const env = {
    ANTHROPIC_API_KEY: secret,
    ANTHROPIC_MODEL: "claude-sonnet-4-20250514",
    ANTHROPIC_MAX_TOKENS: "512",
    ANTHROPIC_TIMEOUT_MS: "100",
    ANTHROPIC_MAX_RETRIES: "2",
    ANTHROPIC_BASE_DELAY_MS: "10",
    ANTHROPIC_MAX_DELAY_MS: "50",
  };
  const messages = [{ role: "user" as const, content: "Hello" }];

  it("validates config before calling the mocked client", async () => {
    const client = { create: vi.fn() };
    await expect(
      handleMessageStream(client, { messages }, { env: {} }),
    ).rejects.toBeInstanceOf(ConfigError);
    expect(client.create).not.toHaveBeenCalled();
  });

  it("injects auth headers, masks secrets in result, and processes streamed events", async () => {
    const client = {
      create: vi.fn(async (_req: MessageRequest, _opts?: ClientRequestOptions) => sampleTextStream),
    };

    const result = await handleMessageStream(
      client,
      { messages },
      { env, headers: { "x-request-source": "unit-test" } },
    );

    expect(client.create).toHaveBeenCalledTimes(1);
    const [sentReq, sentOpts] = client.create.mock.calls[0];
    expect(sentReq).toEqual({
      model: "claude-sonnet-4-20250514",
      max_tokens: 512,
      messages,
      stream: true,
    });
    expect(sentOpts?.headers?.["x-api-key"]).toBe(secret);
    expect(sentOpts?.headers?.["anthropic-version"]).toBe("2023-06-01");
    expect(sentOpts?.headers?.["x-request-source"]).toBe("unit-test");
    expect(sentOpts?.headers?.["Idempotency-Key"]).toBe(result.idempotencyKey);

    expect(result.text).toBe("Hello there!");
    expect(result.stopOutcome.action).toBe("complete");
    expect(result.attempts).toBe(1);
    expect(result.safeConfig.apiKey).toBe("sk-a***4321");
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it("retries mid-stream async iterable failures and timeouts with the same idempotency key", async () => {
    const seenKeys: Array<string | undefined> = [];
    let attempt = 0;

    const client = {
      create: vi.fn(async (_req: MessageRequest, opts?: ClientRequestOptions) => {
        attempt += 1;
        seenKeys.push(opts?.idempotencyKey);

        if (attempt === 1) {
          // Simulate initial request timeout.
          return new Promise<StreamEvent[]>(() => {});
        }

        if (attempt === 2) {
          // Simulate transient mid-stream failure on an AsyncIterable stream.
          return (async function* () {
            yield { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Partial " } };
            throw { status: 529, message: "overloaded mid-stream" };
          })();
        }

        return (async function* () {
          for (const event of sampleToolStream) {
            yield event;
          }
        })();
      }),
    };

    const sleep = vi.fn().mockResolvedValue(undefined);
    const result = await handleMessageStream(
      client,
      { messages },
      { env, timeoutMs: 25, maxRetries: 2, sleep },
    );

    expect(result.attempts).toBe(3);
    expect(seenKeys).toHaveLength(3);
    expect(new Set(seenKeys).size).toBe(1);
    expect(result.stopOutcome.action).toBe("execute_tools");
    expect(result.parsedToolInputs[1]).toEqual({ city: "Ahmedabad" });
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("redacts secrets from mocked client errors when retries are exhausted", async () => {
    const client = {
      create: vi.fn().mockRejectedValue(
        Object.assign(new Error(`Rejected API key ${secret}`), {
          status: 401,
          headers: { "x-api-key": secret },
        }),
      ),
    };

    let caught: unknown;
    try {
      await handleMessageStream(client, { messages }, { env, maxRetries: 1 });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe("Rejected API key [REDACTED]");
    expect(JSON.stringify(caught)).not.toContain(secret);
    expect(client.create).toHaveBeenCalledTimes(1); // 401 is non-transient
  });

  it("fails with TimeoutError when mocked client exceeds timeout on every attempt", async () => {
    const client = {
      create: vi.fn(() => new Promise<StreamEvent[]>(() => {})),
    };
    const sleep = vi.fn().mockResolvedValue(undefined);

    await expect(
      handleMessageStream(
        client,
        { messages },
        { env, timeoutMs: 15, maxRetries: 1, sleep },
      ),
    ).rejects.toBeInstanceOf(TimeoutError);
    expect(client.create).toHaveBeenCalledTimes(2);
  });

  it("supports reusable createStreamHandler with per-request idempotency keys", async () => {
    const client = {
      create: vi.fn().mockResolvedValue(sampleTextStream),
    };
    const handler = createStreamHandler({ env });

    expect(handler.getSafeConfig().apiKey).toBe("sk-a***4321");

    const first = await handler.handle(client, { messages });
    const second = await handler.handle(client, { messages });

    expect(first.idempotencyKey).not.toBe(second.idempotencyKey);
    expect(first.text).toBe("Hello there!");
    expect(second.text).toBe("Hello there!");
  });
});
