/**
 * REST API DurableClient implementation for production use.
 *
 * Communicates with the Zapier-hosted durable execution backend.
 * Uses openapi-fetch for type-safe API requests.
 */

import createClientModule from "openapi-fetch";
import type {
  DueExecutionSource,
  ClaimDueOptions,
  ClaimDueResult,
  CreateExecutionRequest,
  CreateExecutionResponse,
  ExecutionStatus,
  CheckoutRequest,
  CheckoutResponse,
  CheckpointRequest,
  CheckpointResponse,
  DeferredFieldsResponse,
  ReleaseRequest,
  ReleaseResponse,
  CallbackRequest,
  CallbackResponse,
} from "../types";
import {
  CAPABILITY_HEADER,
  CapabilityDeferredReadRetryV1,
  CapabilityPresignedV1,
  STORED_RESULT_CORRUPT_CODE,
} from "../externalization/constants";
import { SDK_WIRE_VERSION_MAX, WIRE_VERSION_HEADER } from "../wire-version";
import {
  CallbackCancelledError,
  CallbackConflictError,
  CallbackExpiredError,
  DeferredReadUnavailableError,
  ExecutionTerminalError,
  IdempotencyConflictError,
  LeaseConflictError,
  RequestOutcomeUnknownError,
  ResultCorruptError,
  ResultNotFoundError,
  WireVersionMismatchError,
} from "../errors";

// openapi-fetch is external in the tsup build, and its CJS entry exposes the
// client factory on `exports.default`. esbuild's node-mode interop therefore
// hands the CJS build the whole exports object instead of the factory, so
// unwrap `.default` when present. The ESM build binds the real default
// export, making the fallback a no-op there.
const createClient =
  (createClientModule as unknown as { default?: typeof createClientModule })
    .default ?? createClientModule;

interface LeaseExecutionsWireRequest {
  inbox: string;
  lease_limit?: number;
  lease_seconds?: number;
}

interface LeasedExecutionWire {
  id: string;
  name: string;
  status: ExecutionStatus;
  input: unknown;
  metadata?: Record<string, unknown> | null;
  inbox: string;
  idempotency_key?: string | null;
  wake_at?: string | null;
  created_at: string;
}

interface LeaseExecutionsWireResponse {
  lease_token: string | null;
  lease_expires_at: string | null;
  results: LeasedExecutionWire[];
}

interface ApiPaths {
  "/api/v0/executions": {
    post: {
      requestBody: { content: { "application/json": CreateExecutionRequest } };
      responses: {
        201: { content: { "application/json": CreateExecutionResponse } };
      };
    };
  };
  "/api/v0/executions/lease": {
    post: {
      requestBody: {
        content: { "application/json": LeaseExecutionsWireRequest };
      };
      responses: {
        200: { content: { "application/json": LeaseExecutionsWireResponse } };
      };
    };
  };
  "/api/v0/executions/{id}/checkout": {
    post: {
      parameters: { path: { id: string } };
      requestBody?: { content: { "application/json": CheckoutRequest } };
      responses: {
        200: { content: { "application/json": CheckoutResponse } };
      };
    };
  };
  "/api/v0/executions/{id}/checkpoint": {
    post: {
      parameters: { path: { id: string } };
      requestBody: { content: { "application/json": CheckpointRequest } };
      responses: {
        200: { content: { "application/json": CheckpointResponse } };
      };
    };
  };
  "/api/v0/executions/{id}/release": {
    post: {
      parameters: { path: { id: string } };
      requestBody: { content: { "application/json": ReleaseRequest } };
      responses: {
        200: { content: { "application/json": ReleaseResponse } };
      };
    };
  };
  "/api/v0/callbacks/{token}": {
    post: {
      parameters: { path: { token: string } };
      requestBody: { content: { "application/json": CallbackRequest } };
      responses: {
        200: { content: { "application/json": CallbackResponse } };
      };
    };
  };
  "/api/v0/executions/{id}/fetch_deferred": {
    post: {
      parameters: { path: { id: string } };
      requestBody: {
        content: {
          "application/json": { lease_token: string; operation_id: string };
        };
      };
      responses: {
        200: { content: { "application/json": DeferredFieldsResponse } };
      };
    };
  };
}

// --- HTTP Retry Utilities ---
// These handle transport-level retry (5xx, network errors).
// Distinct from step retry (business logic retry when user code throws).

export interface HttpRetryConfig {
  /** Maximum number of attempts (default: 3) */
  maxAttempts: number;
  /** Base delay in milliseconds (default: 500) */
  baseDelayMs: number;
  /** Maximum delay cap in milliseconds (default: 5000) */
  maxDelayMs: number;
  /** Jitter factor 0-1 (default: 0.5) */
  jitterFactor: number;
}

export const DEFAULT_HTTP_RETRY_CONFIG: HttpRetryConfig = {
  maxAttempts: 3,
  baseDelayMs: 500,
  maxDelayMs: 5000,
  jitterFactor: 0.5,
};

/**
 * Check if an HTTP status code is retriable.
 * Retriable: 5xx server errors, 408 timeout, 429 rate limit, network errors.
 */
export function isHttpRetriable(status: number | undefined): boolean {
  if (status === undefined) return true; // Network error (no response)
  if (status >= 500) return true; // Server errors
  if (status === 408) return true; // Request timeout
  if (status === 429) return true; // Rate limited
  return false;
}

/**
 * True for the body of the 502 that `fetch_deferred` sends a client that did
 * not advertise `presigned-result-v1` when the result is over the size the
 * server returns inline.
 */
function isLegacySizeLimitBody(body: unknown): boolean {
  return (
    typeof body === "object" &&
    body !== null &&
    (body as { error?: unknown }).error === "result_too_large_for_legacy_sdk"
  );
}

/** True when a JSON:API error body from the server holds an error with `code`. */
function hasErrorCode(body: unknown, code: string): boolean {
  if (typeof body !== "object" || body === null) return false;
  const errors = (body as { errors?: unknown }).errors;
  return (
    Array.isArray(errors) &&
    errors.some(
      (e) =>
        typeof e === "object" &&
        e !== null &&
        (e as { code?: unknown }).code === code,
    )
  );
}

/**
 * Calculate delay for a given retry attempt using exponential backoff with jitter.
 */
export function calculateHttpDelay(
  attempt: number,
  config: HttpRetryConfig,
): number {
  const exponential = config.baseDelayMs * Math.pow(2, attempt - 1);
  const capped = Math.min(exponential, config.maxDelayMs);
  const jitter = Math.random() * config.jitterFactor * capped;
  return Math.floor(capped + jitter);
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("Aborted", "AbortError");
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  if (signal.aborted) {
    return Promise.reject(abortError(signal));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Per-attempt request timeout for every RestClient network call. */
const HTTP_REQUEST_TIMEOUT_SECONDS = 30;

interface HttpResult<T> {
  data?: T;
  error?: unknown;
  response?: Response;
}

/**
 * Marks fetch's own rejections (connection reset, refused connection, DNS
 * failure, a connection dropped mid-body) other than our timeout abort. The
 * request may or may not have reached the server, so a durable write that
 * fails this way has an unknown outcome. The original error is rethrown
 * unchanged; only the mark is added.
 */
const TRANSPORT_FAILURE = Symbol("durable.transportFailure");

function markTransportFailures(fetchImpl: typeof fetch): typeof fetch {
  return async (input, init) => {
    try {
      const response = await fetchImpl(input, init);
      // openapi-fetch reads the body after fetch returns, outside this catch.
      // Draining a clone here buffers the whole body into the original, so a
      // connection dropped mid-body is marked like one dropped before the
      // headers, and openapi-fetch's later read cannot touch the socket.
      await drainBody(response.clone());
      return response;
    } catch (error) {
      if (
        error instanceof Error &&
        error.name !== "AbortError" &&
        !(TRANSPORT_FAILURE in error)
      ) {
        Object.defineProperty(error, TRANSPORT_FAILURE, { value: true });
      }
      throw error;
    }
  };
}

/**
 * Read a body to its end, discarding each chunk as it arrives, so no second
 * full copy of the body is held (`fetchDeferred` can return several
 * megabytes).
 */
async function drainBody(response: Response): Promise<void> {
  const reader = response.body?.getReader();
  if (!reader) return;
  while (!(await reader.read()).done) {
    // Keep reading until the stream ends or rejects.
  }
}

function isTransportFailure(error: unknown): error is Error {
  return error instanceof Error && TRANSPORT_FAILURE in error;
}

/**
 * undici reports every transport failure as a bare "fetch failed" or
 * "terminated" and puts what happened (`read ECONNRESET`, `other side closed`)
 * on the cause.
 */
function describeTransportFailure(error: Error): string {
  return error.cause instanceof Error
    ? `${error.message}: ${error.cause.message}`
    : error.message;
}

/**
 * Run one request attempt under a bounded timeout.
 *
 * A timeout or transport failure is reported as a response-less failure, so
 * `isHttpRetriable` routes it into the caller's retry path instead of ending
 * the call.
 */
async function sendWithTimeout<T>(
  operation: string,
  send: (signal: AbortSignal) => Promise<HttpResult<T>>,
  callerSignal?: AbortSignal,
): Promise<HttpResult<T> & { timedOut?: boolean }> {
  if (callerSignal?.aborted) {
    throw abortError(callerSignal);
  }

  const controller = new AbortController();
  let timedOut = false;

  const onCallerAbort = () => {
    controller.abort(callerSignal?.reason);
  };
  callerSignal?.addEventListener("abort", onCallerAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, HTTP_REQUEST_TIMEOUT_SECONDS * 1000);

  try {
    return await send(controller.signal);
  } catch (error) {
    // Check caller cancellation before transport-failure marking: a caller
    // aborting with a custom reason (e.g. a shutdown Error) must stay a
    // cancel rather than surfacing as RequestOutcomeUnknownError.
    if (callerSignal?.aborted) throw error;
    if (isTransportFailure(error)) {
      return {
        error: {
          error: "transport_failure",
          message: `${operation} transport failure: ${describeTransportFailure(error)}`,
        },
      };
    }
    // Aborting with no reason causes the platform to supply its default — a
    // DOMException named "AbortError", which propagates up verbatim.
    const isTimeoutAbort =
      timedOut && error instanceof Error && error.name === "AbortError";
    if (!isTimeoutAbort) throw error;
    return {
      timedOut: true,
      error: {
        error: "request_timeout",
        message: `${operation} request timed out after ${HTTP_REQUEST_TIMEOUT_SECONDS}s`,
      },
    };
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener("abort", onCallerAbort);
  }
}

function isWireVersionMismatchBody(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (("code" in error && error.code === "wire-version-mismatch") ||
      ("error" in error && error.error === "wire-version-mismatch"))
  );
}

// --- Localhost Test JWT ---

/**
 * Check if a URL is localhost (for auto-generating test JWT).
 */
function isLocalhostUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" || // pii:allow
      parsed.hostname.startsWith("127.")
    );
  } catch {
    return false;
  }
}

/**
 * Generate a test JWT compatible with the durable API in dev mode.
 *
 * When the API is running with JWT signature verification disabled,
 * it skips signature verification but still validates the token structure.
 * This generates a properly-structured JWT for local development.
 */
export function generateLocalhostTestJwt(
  opts: { userId?: string; accountId?: string } = {},
): string {
  const { userId = "test-user-1", accountId = "test-account-1" } = opts;

  const header = { alg: "RS256", typ: "JWT", kid: "localhost-dev-key" };
  const payload = {
    // Standard JWT claims
    sub: `customuser:${userId}`,
    sub_type: "customuser",
    iss: "id.zapier.com",
    aud: "zapier.com",
    exp: Math.floor(Date.now() / 1000) + 86400, // 24 hours
    nbf: Math.floor(Date.now() / 1000),
    iat: Math.floor(Date.now() / 1000),
    jti: `localhost-${Date.now()}`,
    scp: ["user"],
    // Zapier-specific claims
    "zap:acc": accountId,
    "zap:uid": userId,
    "zap:rle": "admin",
    "zap:rlm": "zapier.com",
    "zap:tms": [1],
    "zap:tmsown": [1],
  };

  const encode = (obj: object) =>
    Buffer.from(JSON.stringify(obj)).toString("base64url");
  return `${encode(header)}.${encode(payload)}.localhost-dev-signature`;
}

// --- RestClient ---

export interface RestClientOptions {
  /** Base URL for the API (default: https://sdkapi.zapier.com/api/v0/sdk/code-substrate-runner) */
  baseUrl?: string;
  /** Base URL for callback URLs shown to users (may differ from API baseUrl) */
  callbackBaseUrl?: string;
  /** Authorization token (JWT). Auto-generated for localhost if not provided. */
  token?: string;
  /** Enable debug logging */
  logging?: boolean;
  /** HTTP retry configuration for transient failures (false to disable) */
  httpRetry?: Partial<HttpRetryConfig> | false;
  /**
   * Opt out of advertising the `presigned-result-v1` capability. Without
   * it, the server omits `presigned` blocks on externalized operations and
   * the SDK falls back to `fetchDeferred` for every read. The server returns
   * a result through `fetchDeferred` only up to a size limit, and a read of
   * a larger one fails the execution.
   * Use for restricted-egress environments that cannot reach S3 directly.
   *
   * Note: this does *not* disable the read-side hydration pass — the SDK
   * still scans checkout responses for sentinel-prefixed fields and
   * resolves them via `fetchDeferred`. Sentinels in user data would
   * otherwise leak through as raw strings.
   */
  disablePresignedCapability?: boolean;
  /**
   * Public URL that Zapier's runner POSTs `{ "execution_id": "..." }` to when
   * an execution is ready to resume, so your own servers run the code (push
   * mode). Sent as `resume_url` on every checkout. A `resume_url` passed to
   * `checkout()` takes precedence.
   */
  notificationUrl?: string;
}

export class RestClient implements DueExecutionSource {
  private client: ReturnType<typeof createClient<ApiPaths>>;
  private _callbackBaseUrl: string;
  private logging: boolean;
  private httpRetryConfig: HttpRetryConfig | false;
  private notificationUrl: string | undefined;

  get callbackBaseUrl(): string {
    return this._callbackBaseUrl;
  }

  constructor(options: RestClientOptions = {}) {
    const baseUrl =
      options.baseUrl ??
      "https://sdkapi.zapier.com/api/v0/sdk/code-substrate-runner";
    this._callbackBaseUrl =
      options.callbackBaseUrl ?? `${baseUrl}/api/v0/callbacks`;
    this.logging = options.logging ?? false;
    this.notificationUrl = options.notificationUrl;

    // Configure HTTP retry
    if (options.httpRetry === false) {
      this.httpRetryConfig = false;
    } else {
      this.httpRetryConfig = {
        ...DEFAULT_HTTP_RETRY_CONFIG,
        ...options.httpRetry,
      };
    }

    // Determine token: use provided, or auto-generate for localhost
    let token = options.token;
    if (!token && isLocalhostUrl(baseUrl)) {
      token = generateLocalhostTestJwt();
      if (this.logging) {
        console.log(
          `  [rest-client] Auto-generated test JWT for localhost (requires the backend to be running in development mode)`,
        );
      }
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };

    if (token) {
      headers["Authorization"] = `Bearer ${token}`;
    }

    headers[CAPABILITY_HEADER] = [
      ...(options.disablePresignedCapability ? [] : [CapabilityPresignedV1]),
      CapabilityDeferredReadRetryV1,
    ].join(", ");

    headers[WIRE_VERSION_HEADER] = String(SDK_WIRE_VERSION_MAX);

    this.client = createClient<ApiPaths>({
      baseUrl,
      headers,
      fetch: markTransportFailures(globalThis.fetch),
    });
  }

  setLogging(enabled: boolean): void {
    this.logging = enabled;
  }

  private log(msg: string): void {
    if (this.logging) {
      console.log(`  [rest-client] ${msg}`);
    }
  }

  /**
   * Execute an operation with HTTP retry logic for transient failures.
   * Retries on 5xx, 408, 429, timeouts, and network errors.
   */
  private async withHttpRetry<T>(
    operation: string,
    fn: (signal: AbortSignal) => Promise<HttpResult<T>>,
    options?: {
      /** Handle a 409 identically regardless of retry history. */
      onAny409?: () => T;
      signal?: AbortSignal;
    },
  ): Promise<T> {
    const config = this.httpRetryConfig;
    const maxAttempts = config === false ? 1 : config.maxAttempts;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const { data, error, response, timedOut } = await sendWithTimeout(
        operation,
        fn,
        options?.signal,
      );

      if (data !== undefined) {
        return data;
      }

      const status = response?.status;

      if (status === 409 && options?.onAny409) {
        return options.onAny409();
      }

      if (!isHttpRetriable(status)) {
        throw new Error(`${operation} failed: ${JSON.stringify(error)}`);
      }
      // A retriable failure can follow a committed write, so the last one
      // leaves the outcome unknown rather than failed.
      if (config === false || attempt === maxAttempts) {
        throw new RequestOutcomeUnknownError(
          operation,
          attempt,
          JSON.stringify(error),
        );
      }

      const delay = calculateHttpDelay(attempt, config);
      this.log(
        `${operation}: ${status ?? (timedOut ? "timeout" : "network error")}, retry ${attempt}/${maxAttempts} in ${delay}ms`,
      );
      await sleep(delay, options?.signal);
    }

    // Should never reach here, but TypeScript needs it
    throw new Error(`${operation} failed after ${maxAttempts} attempts`);
  }

  async create(req: CreateExecutionRequest): Promise<CreateExecutionResponse> {
    this.log(`create: ${req.name}`);

    const data = await this.withHttpRetry(
      "create",
      (signal) => this.client.POST("/api/v0/executions", { body: req, signal }),
      {
        onAny409: () => {
          throw new IdempotencyConflictError(
            req.inbox ?? "",
            req.idempotency_key ?? "",
          );
        },
      },
    );

    this.log(`created: ${data.id}`);
    return data;
  }

  /**
   * Atomically claim due executions in `options.namespace` via Zapier's
   * hosted runner (`POST /api/v0/executions/lease`).
   *
   * Wire details (batch `lease_token`, `inbox`, `lease_limit`, `lease_seconds`)
   * stay internal to `RestClient`; each returned item carries the shared batch
   * token as its opaque `claim`.
   *
   * A retried lease is not idempotent: if the first attempt claimed rows whose
   * response was lost, those rows remain held until their lease expires while
   * the retry claims a different batch. Exhausted retriable failures therefore
   * throw `RequestOutcomeUnknownError`.
   */
  async claimDue(options: ClaimDueOptions): Promise<ClaimDueResult> {
    const body: LeaseExecutionsWireRequest = {
      inbox: options.namespace,
      ...(options.limit !== undefined ? { lease_limit: options.limit } : {}),
      ...(options.claimSeconds !== undefined
        ? { lease_seconds: options.claimSeconds }
        : {}),
    };
    this.log(`claimDue: ${options.namespace}`);

    const data = await this.withHttpRetry(
      "claimDue",
      (attemptSignal) =>
        this.client.POST("/api/v0/executions/lease", {
          body,
          signal: attemptSignal,
        }),
      { signal: options.signal },
    );

    const claim = data.lease_token ?? undefined;
    const items = (data.results ?? []).map((row) => ({
      executionId: row.id,
      ...(claim !== undefined ? { claim } : {}),
      name: row.name,
      ...(row.metadata !== undefined ? { metadata: row.metadata } : {}),
    }));

    this.log(`claimed: ${items.length} execution(s)`);
    return { items };
  }

  async checkout(
    executionId: string,
    req?: CheckoutRequest,
  ): Promise<CheckoutResponse> {
    this.log(`checkout: ${executionId}`);

    const data = await this.withHttpRetry(
      "checkout",
      async (signal) => {
        const res = await this.client.POST("/api/v0/executions/{id}/checkout", {
          params: { path: { id: executionId } },
          body: { resume_url: this.notificationUrl, ...req },
          signal,
        });
        if (
          res.response?.status === 426 ||
          isWireVersionMismatchBody(res.error)
        ) {
          throw new WireVersionMismatchError(executionId);
        }
        return res;
      },
      {
        onAny409: () => {
          throw new ExecutionTerminalError(executionId);
        },
      },
    );

    if (data.leased) {
      this.log(
        `checkout: ${executionId}, ${data.operations.length} operations`,
      );
    } else {
      this.log(`checkout: ${executionId}, not leased`);
    }

    return data;
  }

  async checkpoint(
    executionId: string,
    req: CheckpointRequest,
  ): Promise<CheckpointResponse> {
    this.log(`checkpoint: ${req.operation.name} -> ${req.operation.status}`);

    const data = await this.withHttpRetry(
      "checkpoint",
      (signal) =>
        this.client.POST("/api/v0/executions/{id}/checkpoint", {
          params: { path: { id: executionId } },
          body: req,
          signal,
        }),
      {
        onAny409: () => {
          throw new LeaseConflictError(executionId);
        },
      },
    );

    return data;
  }

  async release(
    executionId: string,
    req: ReleaseRequest,
  ): Promise<ReleaseResponse> {
    this.log(`release: ${executionId} -> ${req.status}`);

    const data = await this.withHttpRetry(
      "release",
      (signal) =>
        this.client.POST("/api/v0/executions/{id}/release", {
          params: { path: { id: executionId } },
          body: req,
          signal,
        }),
      {
        onAny409: () => {
          throw new LeaseConflictError(executionId);
        },
      },
    );

    this.log(`release: done=${data.done}`);
    return data;
  }

  async callback(
    token: string,
    req: CallbackRequest,
  ): Promise<CallbackResponse> {
    this.log(`callback: ${token}`);

    // Callback has special error handling - don't use withHttpRetry directly
    const config = this.httpRetryConfig;
    const maxAttempts = config === false ? 1 : config.maxAttempts;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const { data, error, response, timedOut } = await sendWithTimeout(
        "callback",
        (signal) =>
          this.client.POST("/api/v0/callbacks/{token}", {
            params: { path: { token } },
            body: req,
            signal,
          }),
      );

      if (data) {
        this.log(`callback delivered: ${token}`);
        return data;
      }

      // Handle specific error cases (these are not retry-able)
      const errObj = error as { error?: string };
      const status = response?.status;

      // 410/409 are terminal delivery outcomes: 410 = the callback can no
      // longer be delivered (expired or run cancelled); 409 = it already
      // completed with a structurally different payload (an idempotent
      // identical re-delivery returns 200). Surface them as typed errors so a
      // delivering caller can tell these apart from a transient failure. The
      // 410 body distinguishes `cancelled` from `expired`; an unrecognized
      // body defaults to expired so the mapping stays terminal.
      if (status === 410) {
        if (errObj.error === "cancelled") {
          throw new CallbackCancelledError(token);
        }
        throw new CallbackExpiredError(token);
      }
      if (status === 409) {
        throw new CallbackConflictError(token);
      }

      if (errObj.error === "not_found") {
        return { error: "not_found" };
      }
      if (errObj.error === "validation_failed") {
        // Pass through AJV validation error details from API
        const details = (error as { details?: unknown[] }).details ?? [];
        return { error: "validation_failed", details };
      }

      // Check if we should retry
      if (
        config === false ||
        !isHttpRetriable(status) ||
        attempt === maxAttempts
      ) {
        throw new Error(`Failed to deliver callback: ${JSON.stringify(error)}`);
      }

      const delay = calculateHttpDelay(attempt, config);
      this.log(
        `callback: ${status ?? (timedOut ? "timeout" : "network error")}, retry ${attempt}/${maxAttempts} in ${delay}ms`,
      );
      await sleep(delay);
    }

    throw new Error(`Failed to deliver callback after ${maxAttempts} attempts`);
  }

  /**
   * Universal fallback for externalized results: the server fetches and
   * decompresses the S3 bundle and returns the full field bag inline.
   * Used when the SDK has no capability header, when the presigned URL
   * has expired/403'd, or when verification of the presigned path failed.
   *
   * Throws `ResultNotFoundError` on a 404, and `DeferredReadUnavailableError`
   * when the attempts end on a timeout, a network error or a retriable
   * status. A 500 with the code `stored-result-corrupt` throws
   * `ResultCorruptError`. Any other status throws a plain `Error`. So does the 502 the
   * server sends a client that did not advertise `presigned-result-v1` for a
   * result over the size it returns inline: the size is the same on every
   * tick, so that read is not retried.
   */
  async fetchDeferred(
    executionId: string,
    operationId: string,
    leaseToken: string,
  ): Promise<DeferredFieldsResponse> {
    this.log(`fetchDeferred: ${executionId}/${operationId}`);

    const config = this.httpRetryConfig;
    const maxAttempts = config === false ? 1 : config.maxAttempts;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const { data, error, response, timedOut } = await sendWithTimeout(
        "fetchDeferred",
        (signal) =>
          this.client.POST("/api/v0/executions/{id}/fetch_deferred", {
            params: { path: { id: executionId } },
            body: { lease_token: leaseToken, operation_id: operationId },
            signal,
          }),
      );

      if (data !== undefined) {
        return data;
      }

      const status = response?.status;

      // 404 = the server has no such execution or operation; terminal, no
      // retry. An object missing from storage is a 502.
      if (status === 404) {
        throw new ResultNotFoundError(
          `fetchDeferred returned 404 for operation ${operationId}`,
          { executionId, operationId },
        );
      }

      // The server read the stored bytes and they failed its checksum or
      // would not decode. A later read returns the same bytes, so this 500
      // is checked before the rule that retries a 5xx.
      if (hasErrorCode(error, STORED_RESULT_CORRUPT_CODE)) {
        throw new ResultCorruptError(
          `fetchDeferred could not verify or decode the stored result of operation ${operationId}: ${JSON.stringify(error)}`,
          { kind: "unreadable_on_server", executionId, operationId },
        );
      }

      if (isLegacySizeLimitBody(error)) {
        throw new Error(
          `fetchDeferred cannot return the result of operation ${operationId}: ` +
            `it is larger than the server returns to a client that does not ` +
            `advertise presigned-result-v1. Remove the ` +
            `disablePresignedCapability option so the result is read from ` +
            `storage directly. Server response: ${JSON.stringify(error)}`,
        );
      }
      if (!isHttpRetriable(status)) {
        throw new Error(`fetchDeferred failed: ${JSON.stringify(error)}`);
      }
      if (config === false || attempt === maxAttempts) {
        throw new DeferredReadUnavailableError({
          executionId,
          operationId,
          attempts: attempt,
          lastError: JSON.stringify(error),
        });
      }

      const delay = calculateHttpDelay(attempt, config);
      this.log(
        `fetchDeferred: ${status ?? (timedOut ? "timeout" : "network error")}, retry ${attempt}/${maxAttempts} in ${delay}ms`,
      );
      await sleep(delay);
    }

    throw new Error(`fetchDeferred failed after ${maxAttempts} attempts`);
  }
}
