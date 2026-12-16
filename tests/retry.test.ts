import { describe, expect, it, vi } from "vitest";
import { createMessageWithRetry } from "../src/retry";
import type { MessageRequest } from "../src/types";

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
});
