export type EnvSource = Record<string, string | undefined>;

export interface HandlerConfig {
  apiKey: string;
  model: string;
  maxTokens: number;
  baseUrl: string;
  anthropicVersion: string;
  timeoutMs: number;
  totalTimeoutMs?: number;
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export interface SafeHandlerConfig extends Omit<HandlerConfig, "apiKey"> {
  apiKey: string;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export const DEFAULT_CONFIG = {
  model: "claude-sonnet-4-20250514",
  maxTokens: 1024,
  baseUrl: "https://api.anthropic.com",
  anthropicVersion: "2023-06-01",
  timeoutMs: 30_000,
  maxRetries: 3,
  baseDelayMs: 250,
  maxDelayMs: 4_000,
} as const;

const REDACTED = "[REDACTED]";
const SENSITIVE_HEADER_NAMES = new Set([
  "x-api-key",
  "authorization",
  "proxy-authorization",
  "api-key",
]);

function parsePositiveInt(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new ConfigError(`${name} must be a positive integer.`);
  }
  return parsed;
}

function parseNonNegativeInt(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new ConfigError(`${name} must be a non-negative integer.`);
  }
  return parsed;
}

function parseOptionalPositiveInt(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new ConfigError(`${name} must be a positive integer.`);
  }
  return parsed;
}

/** Validate a resolved handler configuration without leaking secret values in error messages. */
export function validateConfig(config: HandlerConfig): HandlerConfig {
  const apiKey = config.apiKey.trim();
  if (!apiKey) {
    throw new ConfigError("Missing required API key (ANTHROPIC_API_KEY).");
  }
  if (/^(your[-_]?api[-_]?key|placeholder|changeme|xxx+)$/i.test(apiKey)) {
    throw new ConfigError("ANTHROPIC_API_KEY must not be a placeholder value.");
  }

  const model = config.model.trim();
  if (!model) {
    throw new ConfigError("model must be a non-empty string.");
  }

  const anthropicVersion = config.anthropicVersion.trim();
  if (!anthropicVersion) {
    throw new ConfigError("anthropicVersion must be a non-empty string.");
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(config.baseUrl);
  } catch {
    throw new ConfigError("baseUrl must be a valid URL.");
  }
  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    throw new ConfigError("baseUrl must use http or https protocol.");
  }

  if (!Number.isInteger(config.maxTokens) || config.maxTokens <= 0) {
    throw new ConfigError("maxTokens must be a positive integer.");
  }
  if (!Number.isFinite(config.timeoutMs) || config.timeoutMs <= 0) {
    throw new ConfigError("timeoutMs must be a positive number.");
  }
  if (config.totalTimeoutMs !== undefined) {
    if (!Number.isFinite(config.totalTimeoutMs) || config.totalTimeoutMs <= 0) {
      throw new ConfigError("totalTimeoutMs must be a positive number.");
    }
    if (config.totalTimeoutMs < config.timeoutMs) {
      throw new ConfigError("totalTimeoutMs must be greater than or equal to timeoutMs.");
    }
  }
  if (!Number.isInteger(config.maxRetries) || config.maxRetries < 0) {
    throw new ConfigError("maxRetries must be a non-negative integer.");
  }
  if (!Number.isFinite(config.baseDelayMs) || config.baseDelayMs < 0) {
    throw new ConfigError("baseDelayMs must be a non-negative number.");
  }
  if (!Number.isFinite(config.maxDelayMs) || config.maxDelayMs < config.baseDelayMs) {
    throw new ConfigError("maxDelayMs must be greater than or equal to baseDelayMs.");
  }

  return {
    ...config,
    apiKey,
    model,
    anthropicVersion,
    baseUrl: parsedUrl.toString().replace(/\/$/, ""),
  };
}

/** Load and validate handler configuration from environment variables and optional overrides. */
export function loadConfig(
  env: EnvSource = process.env,
  overrides: Partial<HandlerConfig> = {},
): HandlerConfig {
  const timeoutMs =
    overrides.timeoutMs ??
    parsePositiveInt(env.ANTHROPIC_TIMEOUT_MS, DEFAULT_CONFIG.timeoutMs, "ANTHROPIC_TIMEOUT_MS");
  const totalTimeoutMs =
    overrides.totalTimeoutMs ??
    parseOptionalPositiveInt(env.ANTHROPIC_TOTAL_TIMEOUT_MS, "ANTHROPIC_TOTAL_TIMEOUT_MS");

  const rawConfig: HandlerConfig = {
    apiKey: overrides.apiKey ?? env.ANTHROPIC_API_KEY ?? "",
    model: overrides.model ?? env.ANTHROPIC_MODEL ?? DEFAULT_CONFIG.model,
    maxTokens:
      overrides.maxTokens ??
      parsePositiveInt(env.ANTHROPIC_MAX_TOKENS, DEFAULT_CONFIG.maxTokens, "ANTHROPIC_MAX_TOKENS"),
    baseUrl: overrides.baseUrl ?? env.ANTHROPIC_BASE_URL ?? DEFAULT_CONFIG.baseUrl,
    anthropicVersion:
      overrides.anthropicVersion ?? env.ANTHROPIC_VERSION ?? DEFAULT_CONFIG.anthropicVersion,
    timeoutMs,
    totalTimeoutMs,
    maxRetries:
      overrides.maxRetries ??
      parseNonNegativeInt(env.ANTHROPIC_MAX_RETRIES, DEFAULT_CONFIG.maxRetries, "ANTHROPIC_MAX_RETRIES"),
    baseDelayMs:
      overrides.baseDelayMs ??
      parseNonNegativeInt(env.ANTHROPIC_BASE_DELAY_MS, DEFAULT_CONFIG.baseDelayMs, "ANTHROPIC_BASE_DELAY_MS"),
    maxDelayMs:
      overrides.maxDelayMs ??
      parseNonNegativeInt(env.ANTHROPIC_MAX_DELAY_MS, DEFAULT_CONFIG.maxDelayMs, "ANTHROPIC_MAX_DELAY_MS"),
  };

  return validateConfig(rawConfig);
}

/** Mask a secret so it is safe for logs and diagnostics. */
export function maskSecret(secret: string): string {
  const trimmed = secret.trim();
  if (trimmed.length < 16) return REDACTED;
  return `${trimmed.slice(0, 4)}***${trimmed.slice(-4)}`;
}

/** Return a copy of the config with secrets masked for safe logging/inspection. */
export function toSafeConfig(config: HandlerConfig): SafeHandlerConfig {
  return {
    ...config,
    apiKey: maskSecret(config.apiKey),
  };
}

/** Build authenticated request headers without mutating caller-supplied headers. */
export function buildAuthHeaders(
  config: Pick<HandlerConfig, "apiKey" | "anthropicVersion">,
  extraHeaders: Record<string, string> = {},
): Record<string, string> {
  return {
    ...extraHeaders,
    "x-api-key": config.apiKey,
    "anthropic-version": config.anthropicVersion,
  };
}

/** Return a copy of headers with credential fields redacted. */
export function redactHeaders(headers: Record<string, string>): Record<string, string> {
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    sanitized[key] = SENSITIVE_HEADER_NAMES.has(key.toLowerCase()) ? REDACTED : value;
  }
  return sanitized;
}

/** Replace any known secret strings inside freeform text with `[REDACTED]`. */
export function redactText(text: string, secrets: string[]): string {
  let result = text;
  for (const secret of secrets) {
    if (secret && secret.trim()) {
      result = result.split(secret).join(REDACTED);
    }
  }
  return result;
}

/** Sanitize an error so secret values in messages or headers cannot leak to callers/logs. */
export function redactError(error: unknown, secrets: string[]): unknown {
  if (secrets.every((s) => !s || !s.trim())) return error;

  if (error instanceof Error) {
    const cleanMessage = redactText(error.message, secrets);
    const errRecord = error as Error & { headers?: Record<string, string>; [key: string]: unknown };
    const hasHeaders =
      typeof errRecord.headers === "object" && errRecord.headers !== null;

    if (cleanMessage === error.message && !hasHeaders) {
      return error;
    }

    const sanitized = new Error(cleanMessage);
    sanitized.name = error.name;
    sanitized.stack = error.stack ? redactText(error.stack, secrets) : undefined;
    for (const [key, value] of Object.entries(errRecord)) {
      if (key === "headers" && hasHeaders) {
        (sanitized as unknown as Record<string, unknown>)[key] = redactHeaders(errRecord.headers!);
      } else {
        (sanitized as unknown as Record<string, unknown>)[key] =
          typeof value === "string" ? redactText(value, secrets) : value;
      }
    }
    return sanitized;
  }

  if (typeof error === "object" && error !== null) {
    const record = error as Record<string, unknown>;
    const copy: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) {
      if (key.toLowerCase() === "headers" && typeof value === "object" && value !== null) {
        copy[key] = redactHeaders(value as Record<string, string>);
      } else if (typeof value === "string") {
        copy[key] = redactText(value, secrets);
      } else {
        copy[key] = value;
      }
    }
    return copy;
  }

  if (typeof error === "string") {
    return redactText(error, secrets);
  }

  return error;
}
