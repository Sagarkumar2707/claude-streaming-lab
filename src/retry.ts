import type { MessageRequest, MockableMessagesClient } from "./types";

export interface RetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  shouldRetry?: (error: unknown) => boolean;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getStatus(error: unknown): number | undefined {
  if (typeof error === "object" && error !== null && "status" in error) {
    const status = (error as { status?: unknown }).status;
    return typeof status === "number" ? status : undefined;
  }
  return undefined;
}

/** Retry transient API/network failures with capped exponential backoff. */
export async function createMessageWithRetry<T>(
  client: MockableMessagesClient<T>,
  request: MessageRequest,
  options: RetryOptions = {},
): Promise<T> {
  const {
    maxRetries = 3,
    baseDelayMs = 250,
    maxDelayMs = 4_000,
    sleep = defaultSleep,
    shouldRetry = (error) => {
      const status = getStatus(error);
      // Common transient HTTP statuses, including Anthropic overload (529).
      return status === undefined || [408, 429, 500, 502, 503, 504, 529].includes(status);
    },
  } = options;

  let attempt = 0;
  while (true) {
    try {
      return await client.create(request);
    } catch (error) {
      if (attempt >= maxRetries || !shouldRetry(error)) throw error;
      const delay = Math.min(baseDelayMs * 2 ** attempt, maxDelayMs);
      attempt += 1;
      await sleep(delay);
    }
  }
}
