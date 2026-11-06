/**
 * Durable Execution Limits
 *
 * Sanity bounds for user-controllable fields. These limits must stay in
 * sync with the server-side schema; changes here require a coordinated
 * server change.
 */

import { DurableValidationError } from "./errors";

/** Duration limits in seconds */
export const DURATION_LIMITS = {
  /** Minimum duration for any timed operation */
  MIN_SECONDS: 1,
  /** Maximum duration: 1 year (365 days) */
  MAX_SECONDS: 365 * 24 * 60 * 60, // 31536000
} as const;

/** Retry attempt limits */
export const RETRY_LIMITS = {
  /** Minimum retry attempts (must try at least once) */
  MIN_ATTEMPTS: 1,
  /** Maximum retry attempts */
  MAX_ATTEMPTS: 100,
  /** Default retry attempts */
  DEFAULT_ATTEMPTS: 5,
} as const;

/** Wait operation limits (ctx.wait) */
export const WAIT_LIMITS = {
  /** Minimum wait duration in seconds */
  MIN_SECONDS: DURATION_LIMITS.MIN_SECONDS,
  /** Maximum wait duration in seconds (1 year) */
  MAX_SECONDS: DURATION_LIMITS.MAX_SECONDS,
} as const;

/** Callback operation limits (ctx.createCallback) */
export const CALLBACK_LIMITS = {
  /** Minimum callback TTL in seconds (1 minute) */
  MIN_SECONDS: 60,
  /** Maximum callback TTL in seconds (1 year) */
  MAX_SECONDS: DURATION_LIMITS.MAX_SECONDS,
  /** Default callback TTL in seconds (30 days) */
  DEFAULT_SECONDS: 30 * 24 * 60 * 60, // 2592000
} as const;

/** Retry delay limits (exponential backoff) */
export const RETRY_DELAY_LIMITS = {
  /** Minimum retry delay in milliseconds */
  MIN_MS: 1000,
  /** Maximum retry delay in milliseconds (5 minutes) */
  MAX_MS: 5 * 60 * 1000, // 300000
  /** Default base retry delay in milliseconds */
  DEFAULT_BASE_MS: 5000,
} as const;

/**
 * Clamp a numeric value to within bounds (silent, no errors).
 * Use for computed values like retry delays.
 */
export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Validate and return wait duration in seconds.
 * @param seconds - User-provided wait duration
 * @throws Error if out of bounds
 *
 * Test mode: Set ZAPIER_DURABLE_TEST_MAX_WAIT_SECONDS to cap wait durations.
 * This allows integration tests to run quickly without waiting for real timers.
 */
export function validateWaitSeconds(seconds: number): number {
  if (!Number.isSafeInteger(seconds)) {
    throw new DurableValidationError(
      seconds,
      `Wait duration must be a whole number of seconds, got ${seconds}`,
    );
  }
  if (seconds < WAIT_LIMITS.MIN_SECONDS || seconds > WAIT_LIMITS.MAX_SECONDS) {
    throw new DurableValidationError(
      seconds,
      `Wait duration must be between ${WAIT_LIMITS.MIN_SECONDS} and ${WAIT_LIMITS.MAX_SECONDS} seconds, got ${seconds}`,
    );
  }

  // Test mode: cap wait durations for faster integration tests
  const testMaxWait = process.env.ZAPIER_DURABLE_TEST_MAX_WAIT_SECONDS;
  if (testMaxWait) {
    const maxWait = parseInt(testMaxWait, 10);
    if (!isNaN(maxWait) && maxWait > 0 && seconds > maxWait) {
      return maxWait;
    }
  }

  return seconds;
}

/**
 * Validate and return callback timeout in seconds.
 * @param seconds - User-provided callback TTL (undefined = use default)
 * @throws Error if explicitly provided value is out of bounds
 *
 * The undefined → DEFAULT_SECONDS fallback is only reached on the legacy
 * (wire_version 0) callback path; v1 calls this only for explicit values.
 */
export function validateCallbackSeconds(seconds: number | undefined): number {
  if (seconds === undefined) {
    return CALLBACK_LIMITS.DEFAULT_SECONDS;
  }
  if (seconds < CALLBACK_LIMITS.MIN_SECONDS) {
    throw new Error(
      `Callback timeout ${seconds}s is below minimum (${CALLBACK_LIMITS.MIN_SECONDS}s = 1 minute)`,
    );
  }
  if (seconds > CALLBACK_LIMITS.MAX_SECONDS) {
    throw new Error(
      `Callback timeout ${seconds}s exceeds maximum (${CALLBACK_LIMITS.MAX_SECONDS}s = 1 year)`,
    );
  }
  return seconds;
}

/** Absolute expires_at from a timeout offset (storage clock, mirroring the server). */
export function computeExpiresAt(
  nowMs: number,
  timeoutSeconds: number,
): string {
  return new Date(nowMs + timeoutSeconds * 1000).toISOString();
}

/** Absolute resume_at from a wait duration (storage clock, mirroring the server). */
export function computeResumeAt(
  nowMs: number,
  durationSeconds: number,
): string {
  return new Date(nowMs + durationSeconds * 1000).toISOString();
}

/**
 * Validate and return max retry attempts.
 * @param attempts - User-provided max attempts (undefined = use default)
 * @throws Error if explicitly provided value is out of bounds
 */
export function validateMaxAttempts(attempts: number | undefined): number {
  if (attempts === undefined) {
    return RETRY_LIMITS.DEFAULT_ATTEMPTS;
  }
  if (attempts < RETRY_LIMITS.MIN_ATTEMPTS) {
    throw new Error(
      `Max attempts ${attempts} is below minimum (${RETRY_LIMITS.MIN_ATTEMPTS})`,
    );
  }
  if (attempts > RETRY_LIMITS.MAX_ATTEMPTS) {
    throw new Error(
      `Max attempts ${attempts} exceeds maximum (${RETRY_LIMITS.MAX_ATTEMPTS})`,
    );
  }
  return attempts;
}

/**
 * Clamp retry delay in milliseconds (for exponential backoff).
 * Silent clamping - this is computed internally, not user-provided.
 * @param ms - Computed retry delay
 * @returns Clamped delay between 1 second and 5 minutes
 *
 * Test mode: Set ZAPIER_DURABLE_TEST_MAX_RETRY_DELAY_MS to cap retry delays.
 * This allows integration tests to run quickly without waiting for retries.
 */
export function clampRetryDelayMs(ms: number): number {
  let maxMs = RETRY_DELAY_LIMITS.MAX_MS;

  // Test mode: cap retry delays for faster integration tests.
  // `..._MS` is the deprecated abbreviated env var, read as a fallback.
  const testMaxDelay =
    process.env.ZAPIER_DURABLE_TEST_MAX_RETRY_DELAY_MILLISECONDS ??
    process.env.ZAPIER_DURABLE_TEST_MAX_RETRY_DELAY_MS;
  if (testMaxDelay) {
    const parsed = parseInt(testMaxDelay, 10);
    if (!isNaN(parsed) && parsed > 0) {
      maxMs = parsed;
    }
  }

  return clamp(ms, RETRY_DELAY_LIMITS.MIN_MS, maxMs);
}
