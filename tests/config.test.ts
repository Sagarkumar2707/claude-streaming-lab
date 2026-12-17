import { describe, expect, it } from "vitest";
import {
  buildAuthHeaders,
  ConfigError,
  DEFAULT_CONFIG,
  loadConfig,
  maskSecret,
  redactError,
  redactHeaders,
  toSafeConfig,
} from "../src/config";

describe("config and secrets handling", () => {
  it("loads defaults from environment variables and normalizes baseUrl", () => {
    const config = loadConfig({
      ANTHROPIC_API_KEY: "  sk-ant-api03-secret-value-9876  ",
      ANTHROPIC_BASE_URL: "https://api.anthropic.com/",
      ANTHROPIC_TIMEOUT_MS: "5000",
      ANTHROPIC_MAX_RETRIES: "2",
    });

    expect(config.apiKey).toBe("sk-ant-api03-secret-value-9876");
    expect(config.model).toBe(DEFAULT_CONFIG.model);
    expect(config.baseUrl).toBe("https://api.anthropic.com");
    expect(config.timeoutMs).toBe(5000);
    expect(config.maxRetries).toBe(2);
  });

  it("rejects missing or placeholder API keys without echoing secrets", () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
    expect(() => loadConfig({ ANTHROPIC_API_KEY: "   " })).toThrow(/Missing required API key/);
    expect(() => loadConfig({ ANTHROPIC_API_KEY: "placeholder" })).toThrow(/placeholder/);
  });

  it("validates numeric bounds and URL protocol", () => {
    const baseEnv = { ANTHROPIC_API_KEY: "sk-ant-api03-valid-key-1234" };

    expect(() => loadConfig(baseEnv, { timeoutMs: 0 })).toThrow(ConfigError);
    expect(() => loadConfig(baseEnv, { timeoutMs: 500, totalTimeoutMs: 400 })).toThrow(
      /totalTimeoutMs/,
    );
    expect(() => loadConfig(baseEnv, { maxRetries: -1 })).toThrow(ConfigError);
    expect(() => loadConfig(baseEnv, { baseDelayMs: 500, maxDelayMs: 100 })).toThrow(
      /maxDelayMs/,
    );
    expect(() => loadConfig(baseEnv, { baseUrl: "ftp://example.com" })).toThrow(/http or https/);
  });

  it("masks secrets and redacts sensitive headers and errors", () => {
    const secret = "sk-ant-api03-very-secret-token-9999";
    const config = loadConfig({ ANTHROPIC_API_KEY: secret });

    expect(maskSecret("short-key")).toBe("[REDACTED]");
    expect(maskSecret(secret)).toBe("sk-a***9999");

    const safe = toSafeConfig(config);
    expect(safe.apiKey).toBe("sk-a***9999");
    expect(JSON.stringify(safe)).not.toContain(secret);

    const headers = buildAuthHeaders(config, { "x-trace-id": "abc" });
    expect(headers["x-api-key"]).toBe(secret);
    expect(redactHeaders(headers)).toEqual({
      "x-trace-id": "abc",
      "x-api-key": "[REDACTED]",
      "anthropic-version": DEFAULT_CONFIG.anthropicVersion,
    });

    const leakyError = Object.assign(new Error(`Auth failed for key ${secret}`), {
      status: 401,
      headers: { "x-api-key": secret },
    });
    const sanitized = redactError(leakyError, [secret]) as Error & {
      status?: number;
      headers?: Record<string, string>;
    };
    expect(sanitized.message).toBe("Auth failed for key [REDACTED]");
    expect(sanitized.status).toBe(401);
    expect(sanitized.headers?.["x-api-key"]).toBe("[REDACTED]");
  });
});
