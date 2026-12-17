import { describe, expect, it, vi } from "vitest";
import {
  createMessageWithRetry,
  RequestAbortedError,
  TimeoutError,
} from "../src/retry";
import type { ClientRequestOptions, MessageRequest } from "../src/types";

const request: MessageRequest = {
  model: "claude-sonnet",
  max_tokens: 100,
  messages: [{ role: "user", content: "Say hello" }],
};

describe("createMessageWithRetry", () => {
  it("retries transient errors with exponential backoff, then succeeds", async () => {
    const client = {
      create: vi.fn()
        .mockRejectedValueOnce({ status: 529, message: "overloaded" })
        .mockRejectedValueOnce({ status: 503, message: "unavailable" })
        .mockResolvedValueOnce({ content: "Hello" }),
    };
    const sleep = vi.fn().mockResolvedValue(undefined);

    const result = await createMessageWithRetry(client, request, {
      maxRetries: 3,
      baseDelayMs: 100,
      sleep,
    });

    expect(result).toEqual({ content: "Hello" });
    expect(client.create).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls).toEqual([[100], [200]]);
  });

  it("does not retry non-transient client errors", async () => {
    const client = { create: vi.fn().mockRejectedValue({ status: 400, message: "bad request" }) };
    const sleep = vi.fn();

    await expect(createMessageWithRetry(client, request, { sleep })).rejects.toMatchObject({ status: 400 });
    expect(client.create).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("stops after the configured retry count", async () => {
    const client = { create: vi.fn().mockRejectedValue({ status: 429, message: "rate limited" }) };
    const sleep = vi.fn().mockResolvedValue(undefined);

    await expect(createMessageWithRetry(client, request, {
      maxRetries: 2,
      baseDelayMs: 50,
      sleep,
    })).rejects.toMatchObject({ status: 429 });

    expect(client.create).toHaveBeenCalledTimes(3); // initial attempt + 2 retries
    expect(sleep.mock.calls).toEqual([[50], [100]]);
  });

  it("reuses the same idempotency key across retries and creates unique keys per request", async () => {
    const seenKeys: Array<string | undefined> = [];
    const seenHeaders: Array<string | undefined> = [];
    const client = {
      create: vi.fn(async (_req: MessageRequest, opts?: ClientRequestOptions) => {
        seenKeys.push(opts?.idempotencyKey);
        seenHeaders.push(opts?.headers?.["Idempotency-Key"]);
        if (seenKeys.length < 3) {
          throw { status: 503, message: "unavailable" };
        }
        return { ok: true };
      }),
    };
    const sleep = vi.fn().mockResolvedValue(undefined);

    await createMessageWithRetry(client, request, { maxRetries: 2, sleep });
    expect(seenKeys).toHaveLength(3);
    expect(new Set(seenKeys).size).toBe(1);
    expect(seenHeaders).toEqual(seenKeys);

    const nextKeys: Array<string | undefined> = [];
    const secondClient = {
      create: vi.fn(async (_req: MessageRequest, opts?: ClientRequestOptions) => {
        nextKeys.push(opts?.idempotencyKey);
        return { ok: true };
      }),
    };
    await createMessageWithRetry(secondClient, request, { sleep });
    expect(nextKeys[0]).toBeTruthy();
    expect(nextKeys[0]).not.toBe(seenKeys[0]);
  });

  it("times out hanging attempts, aborts their signal, and retries idempotently", async () => {
    const signals: Array<AbortSignal | undefined> = [];
    const keys: Array<string | undefined> = [];
    let attempt = 0;

    const client = {
      create: vi.fn((_req: MessageRequest, opts?: ClientRequestOptions) => {
        attempt += 1;
        signals.push(opts?.signal);
        keys.push(opts?.idempotencyKey);
        if (attempt === 1) {
          // Hang forever even if signal is ignored, to verify timeout race.
          return new Promise<string>(() => {});
        }
        return Promise.resolve("recovered");
      }),
    };
    const sleep = vi.fn().mockResolvedValue(undefined);

    const result = await createMessageWithRetry(client, request, {
      timeoutMs: 20,
      maxRetries: 1,
      baseDelayMs: 5,
      idempotencyKey: "req-fixed-key",
      sleep,
    });

    expect(result).toBe("recovered");
    expect(signals[0]?.aborted).toBe(true);
    expect(keys).toEqual(["req-fixed-key", "req-fixed-key"]);
    expect(sleep).toHaveBeenCalledWith(5);
  });

  it("throws TimeoutError when all attempts time out or totalTimeoutMs is exceeded", async () => {
    const client = {
      create: vi.fn(() => new Promise<never>(() => {})),
    };
    let currentTime = 0;
    const sleep = vi.fn(async (ms: number) => {
      currentTime += ms;
    });

    await expect(
      createMessageWithRetry(client, request, {
        timeoutMs: 15,
        totalTimeoutMs: 25,
        maxRetries: 3,
        baseDelayMs: 20,
        now: () => {
          const t = currentTime;
          currentTime += 15;
          return t;
        },
        sleep,
      }),
    ).rejects.toBeInstanceOf(TimeoutError);
  });

  it("stops immediately without retrying when caller signal aborts", async () => {
    const controller = new AbortController();
    const client = {
      create: vi.fn((_req: MessageRequest, opts?: ClientRequestOptions) => {
        return new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        });
      }),
    };
    const sleep = vi.fn();

    const promise = createMessageWithRetry(client, request, {
      signal: controller.signal,
      maxRetries: 3,
      sleep,
    });
    controller.abort("user cancelled");

    await expect(promise).rejects.toBeInstanceOf(RequestAbortedError);
    expect(client.create).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("respects Retry-After capped at maxDelayMs and redacts secrets on final failure", async () => {
    const secret = "sk-ant-secret-key-99999";
    const client = {
      create: vi
        .fn()
        .mockRejectedValueOnce({ status: 429, headers: { "retry-after": "10" } })
        .mockRejectedValueOnce(new Error(`Upstream error with ${secret}`)),
    };
    const sleep = vi.fn().mockResolvedValue(undefined);

    await expect(
      createMessageWithRetry(client, request, {
        maxRetries: 1,
        baseDelayMs: 100,
        maxDelayMs: 500,
        secretsToRedact: [secret],
        sleep,
      }),
    ).rejects.toThrow("Upstream error with [REDACTED]");

    expect(sleep).toHaveBeenCalledWith(500);
  });
});
