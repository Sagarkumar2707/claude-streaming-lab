import { randomUUID } from "node:crypto";
import { redactError } from "./config";
import type { ClientRequestOptions, MessageRequest, MockableMessagesClient } from "./types";

const TRANSIENT_STATUSES = new Set([408, 429, 500, 502, 503, 504, 529]);

export class TimeoutError extends Error {
  readonly isTimeout = true;
  readonly timeoutMs: number;

  constructor(message: string, timeoutMs: number) {
    super(message);
    this.name = "TimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

export class RequestAbortedError extends Error {
  readonly isAborted = true;

  constructor(message = "Request was aborted by caller.") {
    super(message);
    this.name = "RequestAbortedError";
  }
}

export interface RetryAttemptInfo {
  attempt: number;
  delayMs: number;
  error: unknown;
  idempotencyKey: string;
}

export interface RetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  timeoutMs?: number;
  totalTimeoutMs?: number;
  signal?: AbortSignal;
  idempotencyKey?: string;
  generateIdempotencyKey?: () => string;
  headers?: Record<string, string>;
  secretsToRedact?: string[];
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  shouldRetry?: (error: unknown) => boolean;
  onRetry?: (info: RetryAttemptInfo) => void;
}

export interface RetryExecutionResult<T> {
  value: T;
  attempts: number;
  idempotencyKey: string;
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

function getRetryAfterMs(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const record = error as {
    retryAfterMs?: unknown;
    headers?: Record<string, string | undefined>;
  };
  if (typeof record.retryAfterMs === "number" && Number.isFinite(record.retryAfterMs) && record.retryAfterMs >= 0) {
    return record.retryAfterMs;
  }
  const headerVal =
    record.headers?.["retry-after"] ??
    record.headers?.["Retry-After"];
  if (typeof headerVal === "string") {
    const seconds = Number(headerVal.trim());
    if (Number.isFinite(seconds) && seconds >= 0) {
      return seconds * 1000;
    }
  }
  return undefined;
}

function isCallerAbort(error: unknown, externalSignal?: AbortSignal): boolean {
  if (externalSignal?.aborted) return true;
  if (error instanceof RequestAbortedError) return true;
  if (error instanceof Error && error.name === "AbortError" && !(error instanceof TimeoutError)) {
    return true;
  }
  return false;
}

export function isTransientError(error: unknown): boolean {
  if (error instanceof TimeoutError) return true;
  if (typeof error === "object" && error !== null && (error as { isTimeout?: unknown }).isTimeout === true) {
    return true;
  }
  const status = getStatus(error);
  return status === undefined || TRANSIENT_STATUSES.has(status);
}

async function runAttemptWithTimeout<T>(
  fn: (requestOptions: ClientRequestOptions) => Promise<T>,
  baseOptions: Omit<ClientRequestOptions, "signal" | "timeoutMs">,
  timeoutMs: number | undefined,
  externalSignal: AbortSignal | undefined,
): Promise<T> {
  if (externalSignal?.aborted) {
    throw new RequestAbortedError(
      typeof externalSignal.reason === "string"
        ? externalSignal.reason
        : "Request was aborted by caller.",
    );
  }

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onExternalAbort: (() => void) | undefined;

  const racePromises: Array<Promise<T>> = [];

  if (externalSignal) {
    const abortPromise = new Promise<never>((_, reject) => {
      onExternalAbort = () => {
        const abortErr = new RequestAbortedError(
          typeof externalSignal.reason === "string"
            ? externalSignal.reason
            : "Request was aborted by caller.",
        );
        controller.abort(abortErr);
        reject(abortErr);
      };
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    });
    racePromises.push(abortPromise);
  }

  if (timeoutMs !== undefined) {
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const timeoutErr = new TimeoutError(`Request timed out after ${timeoutMs}ms.`, timeoutMs);
        controller.abort(timeoutErr);
        reject(timeoutErr);
      }, timeoutMs);
    });
    racePromises.push(timeoutPromise);
  }

  const requestOptions: ClientRequestOptions = {
    ...baseOptions,
    timeoutMs,
    signal: controller.signal,
  };

  try {
    const callPromise = Promise.resolve().then(() => fn(requestOptions));
    if (racePromises.length === 0) {
      return await callPromise;
    }
    // Prevent unhandled rejection if the underlying call rejects after timeout/abort wins the race.
    callPromise.catch(() => {});
    return await Promise.race([callPromise, ...racePromises]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (externalSignal && onExternalAbort) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }
}

/**
 * Execute an operation with per-attempt/total timeouts, caller cancellation,
 * and idempotent exponential-backoff retries, returning execution metadata.
 */
export async function executeWithRetry<T>(
  operation: (requestOptions: ClientRequestOptions) => Promise<T>,
  options: RetryOptions = {},
): Promise<RetryExecutionResult<T>> {
  const {
    maxRetries = 3,
    baseDelayMs = 250,
    maxDelayMs = 4_000,
    timeoutMs,
    totalTimeoutMs,
    signal,
    idempotencyKey = options.generateIdempotencyKey ? options.generateIdempotencyKey() : randomUUID(),
    headers = {},
    secretsToRedact = [],
    sleep = defaultSleep,
    now = Date.now,
    shouldRetry = isTransientError,
    onRetry,
  } = options;

  const deadline = totalTimeoutMs !== undefined ? now() + totalTimeoutMs : undefined;
  const requestHeaders: Record<string, string> = {
    ...headers,
    "Idempotency-Key": idempotencyKey,
  };

  let attempt = 0;
  while (true) {
    const remainingTotalMs = deadline !== undefined ? deadline - now() : undefined;
    if (remainingTotalMs !== undefined && remainingTotalMs <= 0) {
      throw redactError(
        new TimeoutError(`Total request timeout of ${totalTimeoutMs}ms exceeded.`, totalTimeoutMs!),
        secretsToRedact,
      );
    }

    const attemptTimeoutMs =
      timeoutMs !== undefined && remainingTotalMs !== undefined
        ? Math.min(timeoutMs, remainingTotalMs)
        : timeoutMs ?? remainingTotalMs;

    try {
      const value = await runAttemptWithTimeout(
        operation,
        { idempotencyKey, headers: requestHeaders },
        attemptTimeoutMs,
        signal,
      );
      return {
        value,
        attempts: attempt + 1,
        idempotencyKey,
      };
    } catch (error) {
      const sanitizedError = redactError(error, secretsToRedact);

      // Caller-initiated aborts are never transient and must stop immediately.
      if (isCallerAbort(sanitizedError, signal)) {
        throw sanitizedError;
      }

      if (attempt >= maxRetries || !shouldRetry(sanitizedError)) {
        throw sanitizedError;
      }

      const retryAfterMs = getRetryAfterMs(sanitizedError);
      const exponentialDelay = Math.min(baseDelayMs * 2 ** attempt, maxDelayMs);
      const delay = retryAfterMs !== undefined ? Math.min(retryAfterMs, maxDelayMs) : exponentialDelay;

      if (deadline !== undefined) {
        const remainingBeforeSleep = deadline - now();
        if (remainingBeforeSleep <= 0 || delay >= remainingBeforeSleep) {
          throw redactError(
            new TimeoutError(`Total request timeout of ${totalTimeoutMs}ms exceeded.`, totalTimeoutMs!),
            secretsToRedact,
          );
        }
      }

      attempt += 1;
      onRetry?.({
        attempt,
        delayMs: delay,
        error: sanitizedError,
        idempotencyKey,
      });
      await sleep(delay);
    }
  }
}

/** Retry transient API/network failures with capped exponential backoff and idempotency keys. */
export async function createMessageWithRetry<T>(
  client: MockableMessagesClient<T>,
  request: MessageRequest,
  options: RetryOptions = {},
): Promise<T> {
  const result = await executeWithRetry(
    (requestOptions) => client.create(request, requestOptions),
    options,
  );
  return result.value;
}
