/**
 * Tests for HTTP retry utilities in RestClient.
 */

import { afterEach, assert, describe, it, expect, vi } from "vitest";
import {
  RestClient,
  isHttpRetriable,
  calculateHttpDelay,
  DEFAULT_HTTP_RETRY_CONFIG,
  type HttpRetryConfig,
  type RestClientOptions,
} from "./rest";
import {
  CallbackCancelledError,
  CallbackConflictError,
  CallbackExpiredError,
  CallbackGoneError,
  DeferredReadUnavailableError,
  ExecutionTerminalError,
  IdempotencyConflictError,
  LeaseConflictError,
  RequestOutcomeUnknownError,
  ResultCorruptError,
  ResultNotFoundError,
  WireVersionMismatchError,
} from "../errors";
import { SDK_WIRE_VERSION_MAX, WIRE_VERSION_HEADER } from "../wire-version";
import { MemoryClient } from "./memory";
import { runTick } from "../runner";
import type { DurableContext } from "../context";
import { CAPABILITY_HEADER } from "../externalization/constants";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("isHttpRetriable", () => {
  it("returns true for 5xx server errors", () => {
    expect(isHttpRetriable(500)).toBe(true);
    expect(isHttpRetriable(502)).toBe(true);
    expect(isHttpRetriable(503)).toBe(true);
    expect(isHttpRetriable(504)).toBe(true);
    expect(isHttpRetriable(599)).toBe(true);
  });

  it("returns true for 408 timeout", () => {
    expect(isHttpRetriable(408)).toBe(true);
  });

  it("returns true for 429 rate limited", () => {
    expect(isHttpRetriable(429)).toBe(true);
  });

  it("returns true for undefined (network error)", () => {
    expect(isHttpRetriable(undefined)).toBe(true);
  });

  it("returns false for 2xx success", () => {
    expect(isHttpRetriable(200)).toBe(false);
    expect(isHttpRetriable(201)).toBe(false);
    expect(isHttpRetriable(204)).toBe(false);
  });

  it("returns false for 4xx client errors (except 408/429)", () => {
    expect(isHttpRetriable(400)).toBe(false);
    expect(isHttpRetriable(401)).toBe(false);
    expect(isHttpRetriable(403)).toBe(false);
    expect(isHttpRetriable(404)).toBe(false);
    expect(isHttpRetriable(409)).toBe(false);
    expect(isHttpRetriable(422)).toBe(false);
    // 426 wire-version-mismatch is terminal — an under-versioned SDK must
    // surface "upgrade", never spin against an immutable stamped version.
    expect(isHttpRetriable(426)).toBe(false);
  });
});

describe("RestClient durable inbox", () => {
  it("keeps the existing create request unchanged when inbox options are absent", async () => {
    const { client, fetchMock } = stubbedClient([
      jsonResponse(201, {
        id: "execution-1",
        name: "reply",
        status: "running",
        created_at: "2026-06-19T00:00:00.000Z",
      }),
    ]);

    await client.create({ name: "reply", input: { text: "hello" } });

    expect(await sentBody(fetchMock)).toEqual({
      name: "reply",
      input: { text: "hello" },
    });
  });

  it("creates an execution with inbox idempotency", async () => {
    const fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: "execution-1",
          name: "reply",
          status: "running",
          inbox: "slack-replies",
          idempotency_key: "message-1",
          created_at: "2026-06-19T00:00:00.000Z",
        }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetch);
    const client = new RestClient({
      baseUrl: "https://durable.example.com",
      token: "token",
      httpRetry: false,
    });

    const result = await client.create({
      name: "reply",
      input: { text: "hello" },
      inbox: "slack-replies",
      idempotency_key: "message-1",
    });

    expect(result.id).toBe("execution-1");
    expect(await (fetch.mock.calls[0]?.[0] as Request).json()).toEqual({
      name: "reply",
      input: { text: "hello" },
      inbox: "slack-replies",
      idempotency_key: "message-1",
    });
  });

  it("throws IdempotencyConflictError when create 409s on the first attempt", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ errors: [{ detail: "reused" }] }), {
          status: 409,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );
    const client = new RestClient({
      baseUrl: "https://durable.example.com",
      token: "token",
      httpRetry: false,
    });

    const error = await client
      .create({
        name: "reply",
        input: { text: "hello" },
        inbox: "slack-replies",
        idempotency_key: "message-1",
      })
      .catch((thrown: unknown) => thrown);

    expect((error as Error).name).toBe("IdempotencyConflictError");
    expect(error).toBeInstanceOf(IdempotencyConflictError);
  });

  it("keeps an idempotency conflict typed after a transient response", async () => {
    const { client } = stubbedClient([
      jsonResponse(500, { error: "boom" }),
      jsonResponse(409, { error: "reused" }),
    ]);

    await expect(
      client.create({
        name: "reply",
        input: { text: "hello" },
        inbox: "slack-replies",
        idempotency_key: "message-1",
      }),
    ).rejects.toBeInstanceOf(IdempotencyConflictError);
  });
});

describe("calculateHttpDelay", () => {
  const config: HttpRetryConfig = {
    maxAttempts: 3,
    baseDelayMs: 500,
    maxDelayMs: 5000,
    jitterFactor: 0, // No jitter for deterministic tests
  };

  it("applies exponential backoff", () => {
    // attempt 1: 500 * 2^0 = 500
    expect(calculateHttpDelay(1, config)).toBe(500);
    // attempt 2: 500 * 2^1 = 1000
    expect(calculateHttpDelay(2, config)).toBe(1000);
    // attempt 3: 500 * 2^2 = 2000
    expect(calculateHttpDelay(3, config)).toBe(2000);
    // attempt 4: 500 * 2^3 = 4000
    expect(calculateHttpDelay(4, config)).toBe(4000);
  });

  it("caps at maxDelayMs", () => {
    // attempt 5: 500 * 2^4 = 8000, capped to 5000
    expect(calculateHttpDelay(5, config)).toBe(5000);
    // attempt 6: would be 16000, capped to 5000
    expect(calculateHttpDelay(6, config)).toBe(5000);
  });

  it("adds jitter when jitterFactor > 0", () => {
    const jitterConfig: HttpRetryConfig = {
      ...config,
      jitterFactor: 0.5,
    };

    // Run multiple times and verify variance
    const delays = new Set<number>();
    for (let i = 0; i < 100; i++) {
      delays.add(calculateHttpDelay(1, jitterConfig));
    }

    // With jitter, we should see multiple different values
    expect(delays.size).toBeGreaterThan(1);

    // All values should be between base (500) and base + jitter (750)
    for (const delay of delays) {
      expect(delay).toBeGreaterThanOrEqual(500);
      expect(delay).toBeLessThanOrEqual(750);
    }
  });

  it("uses default config values", () => {
    expect(DEFAULT_HTTP_RETRY_CONFIG.maxAttempts).toBe(3);
    expect(DEFAULT_HTTP_RETRY_CONFIG.baseDelayMs).toBe(500);
    expect(DEFAULT_HTTP_RETRY_CONFIG.maxDelayMs).toBe(5000);
    expect(DEFAULT_HTTP_RETRY_CONFIG.jitterFactor).toBe(0.5);
  });
});

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** What one fetch attempt does: answer with a response, or run this. */
type Attempt =
  | Response
  | ((signal: AbortSignal | null | undefined) => Promise<Response>);

/**
 * An attempt that never answers, leaving the request's own timeout to abort it.
 * Rejects with the abort, as a real fetch does — or with `rejectWith` to stand
 * in for a real failure landing in the same window as the timer.
 */
function stall(rejectWith?: Error): Attempt {
  return (signal) =>
    new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener("abort", () =>
        reject(rejectWith ?? signal.reason),
      );
    });
}

function stubbedClient(
  attempts: Attempt[],
  options: RestClientOptions = {},
): { client: RestClient; fetchMock: ReturnType<typeof vi.fn> } {
  const fetchMock = vi.fn();
  for (const attempt of attempts) {
    fetchMock.mockImplementationOnce(
      (input: RequestInfo | URL, init?: RequestInit) =>
        typeof attempt === "function"
          ? attempt(input instanceof Request ? input.signal : init?.signal)
          : Promise.resolve(attempt),
    );
  }
  // openapi-fetch captures globalThis.fetch at createClient() time, so the
  // stub must be installed before the RestClient is constructed.
  vi.stubGlobal("fetch", fetchMock);
  const client = new RestClient({
    baseUrl: "https://api.example.com",
    token: "test-token",
    httpRetry: {
      maxAttempts: 3,
      baseDelayMs: 1,
      maxDelayMs: 2,
      jitterFactor: 0,
    },
    ...options,
  });
  return { client, fetchMock };
}

function sentSignal(
  fetchMock: ReturnType<typeof vi.fn>,
  callIndex = 0,
): AbortSignal | null | undefined {
  const [first, second] = fetchMock.mock.calls[callIndex];
  return first instanceof Request
    ? first.signal
    : (second as RequestInit | undefined)?.signal;
}

function sentHeaders(fetchMock: ReturnType<typeof vi.fn>): Headers {
  const [first, second] = fetchMock.mock.calls[0];
  return first instanceof Request
    ? first.headers
    : new Headers((second as RequestInit | undefined)?.headers);
}

async function sentBody(
  fetchMock: ReturnType<typeof vi.fn>,
): Promise<Record<string, unknown>> {
  const [first, second] = fetchMock.mock.calls[0];
  const raw =
    first instanceof Request
      ? await first.clone().text()
      : (second as RequestInit | undefined)?.body;
  return typeof raw === "string" ? JSON.parse(raw) : {};
}

/**
 * An attempt whose fetch rejects before any response arrives, the way undici
 * reports a reset, refused connection or DNS failure.
 */
function connectionReset(): Attempt {
  return () =>
    Promise.reject(
      new TypeError("fetch failed", {
        cause: Object.assign(new Error("read ECONNRESET"), {
          code: "ECONNRESET",
        }),
      }),
    );
}

const PARTIAL_JSON_BODY = new TextEncoder().encode('{"ok":');

/**
 * An attempt whose response headers arrive but whose connection drops while
 * the body is still streaming, the way undici reports it. The drop comes only
 * once the reader has taken the first chunk.
 */
function bodyCutOff(): Response {
  let chunksSent = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (chunksSent++ === 0) {
        controller.enqueue(PARTIAL_JSON_BODY);
        return;
      }
      controller.error(
        new TypeError("terminated", { cause: new Error("other side closed") }),
      );
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * An attempt whose response headers arrive but whose body never finishes,
 * leaving the request's own timeout to abort the read. The body rejects with
 * the abort, as a real fetch's does.
 */
function bodyStall(): Attempt {
  return (signal) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(PARTIAL_JSON_BODY);
        signal?.addEventListener("abort", () =>
          controller.error(signal.reason),
        );
      },
    });
    return Promise.resolve(
      new Response(body, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
  };
}

const CHECKPOINT_OPERATION = {
  name: "approval",
  type: "callback" as const,
  status: "pending" as const,
};

/** Every RestClient request, named as its errors and logs name it. */
const EVERY_REQUEST: [string, (client: RestClient) => Promise<unknown>][] = [
  ["create", (client) => client.create({ name: "w", input: {} })],
  ["checkout", (client) => client.checkout("exec-1")],
  [
    "checkpoint",
    (client) =>
      client.checkpoint("exec-1", {
        lease_token: "lease-1",
        operation: CHECKPOINT_OPERATION,
      }),
  ],
  [
    "release",
    (client) =>
      client.release("exec-1", {
        lease_token: "lease-1",
        status: "completed",
      }),
  ],
  ["callback", (client) => client.callback("cb-token", { ok: true })],
  [
    "fetchDeferred",
    (client) => client.fetchDeferred("exec-1", "op-1", "lease-1"),
  ],
];

/**
 * The requests that write durable state (checkout takes a lease), so a
 * retriable failure on the last attempt leaves their outcome unknown.
 */
const DURABLE_WRITES = new Set(["create", "checkout", "checkpoint", "release"]);

describe("RestClient checkout wire-version-mismatch (426) discrimination", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ["code", { code: "wire-version-mismatch" }],
    ["error", { error: "wire-version-mismatch" }],
  ])(
    "first-attempt 426 carrying the mismatch under `%s` throws WireVersionMismatchError",
    async (_key, body) => {
      const { client, fetchMock } = stubbedClient([jsonResponse(426, body)]);

      await expect(client.checkout("exec-1")).rejects.toBeInstanceOf(
        WireVersionMismatchError,
      );
      // Terminal: no retry attempts follow the typed throw.
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it("a 426 with an unrecognized body still surfaces the typed terminal error", async () => {
    // 426 Upgrade Required is the definitive signal; the typed "upgrade the
    // SDK" outcome must not depend on the body shape matching, or a 426
    // with an unexpected body would degrade to a generic failure.
    const { client, fetchMock } = stubbedClient([
      jsonResponse(426, { error: "Upgrade Required" }),
    ]);

    await expect(client.checkout("exec-1")).rejects.toBeInstanceOf(
      WireVersionMismatchError,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a mismatch 426 on a retry attempt is never masked as lease contention", async () => {
    // on409 (-> { leased: false }) only consults attempt > 1; the mismatch
    // check throws inside fn() on every attempt, so it must win even in
    // the exact scenario on409 exists for.
    const { client } = stubbedClient([
      jsonResponse(500, { error: "boom" }),
      jsonResponse(426, { code: "wire-version-mismatch" }),
    ]);

    await expect(client.checkout("exec-1")).rejects.toBeInstanceOf(
      WireVersionMismatchError,
    );
  });

  it("a 409 on a retry attempt remains a terminal execution", async () => {
    const { client } = stubbedClient([
      jsonResponse(500, { error: "boom" }),
      jsonResponse(409, { error: "conflict" }),
    ]);

    await expect(client.checkout("exec-1")).rejects.toBeInstanceOf(
      ExecutionTerminalError,
    );
  });

  it("a 409 on the first attempt throws ExecutionTerminalError", async () => {
    // Checkout only ever 409s on a terminal execution; a held lease comes back
    // as 200 { leased: false }. Terminal, so no retry attempts follow.
    const { client, fetchMock } = stubbedClient([
      jsonResponse(409, { error: "conflict" }),
    ]);

    await expect(client.checkout("exec-1")).rejects.toBeInstanceOf(
      ExecutionTerminalError,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("wire-version-mismatch wire contract tripwire", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // Hardcoded (not imported) to catch drift in this cross-service contract
  // with the server.
  const WIRE_MISMATCH_STATUS = 426;
  const WIRE_MISMATCH_CODE = "wire-version-mismatch";

  it("recognizes status 426 + the wire-version-mismatch code as a terminal upgrade signal", async () => {
    const { client, fetchMock } = stubbedClient([
      jsonResponse(WIRE_MISMATCH_STATUS, { error: WIRE_MISMATCH_CODE }),
    ]);

    await expect(client.checkout("exec-1")).rejects.toBeInstanceOf(
      WireVersionMismatchError,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("WireVersionMismatchError export", () => {
  it("is reachable from both public barrels", async () => {
    // rest.ts throws it and consumers instanceof-check it, so it must be
    // importable from the package entry points, not just ../errors.
    const root = await import("../index");
    const runner = await import("../runner/index");
    expect(root.WireVersionMismatchError).toBe(WireVersionMismatchError);
    expect(runner.WireVersionMismatchError).toBe(WireVersionMismatchError);
  });
});

describe("RestClient callback delivery 410/409 discrimination", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // 410 with `error: "expired"` or an unrecognized body maps to
  // CallbackExpiredError; `error: "cancelled"` maps to CallbackCancelledError.
  it("maps a 410 Gone with expired body to CallbackExpiredError", async () => {
    const canonical = stubbedClient([jsonResponse(410, { error: "expired" })]);
    await expect(
      canonical.client.callback("cb-token", { ok: true }),
    ).rejects.toBeInstanceOf(CallbackExpiredError);
    expect(canonical.fetchMock).toHaveBeenCalledTimes(1);

    const unrecognizedBody = stubbedClient([
      jsonResponse(410, { error: "Gone" }),
    ]);
    await expect(
      unrecognizedBody.client.callback("cb-token-xyz", {}),
    ).rejects.toMatchObject({ token: "cb-token-xyz" });
    // Unrecognized body defaults to expired, not cancelled.
    await expect(
      stubbedClient([jsonResponse(410, { error: "Gone" })]).client.callback(
        "cb-token",
        {},
      ),
    ).rejects.toBeInstanceOf(CallbackExpiredError);

    const afterRetriableFailure = stubbedClient([
      jsonResponse(500, { error: "boom" }),
      jsonResponse(410, { error: "expired" }),
    ]);
    await expect(
      afterRetriableFailure.client.callback("cb-token", {}),
    ).rejects.toBeInstanceOf(CallbackExpiredError);
    expect(afterRetriableFailure.fetchMock).toHaveBeenCalledTimes(2);
  });

  it("maps a 410 Gone with cancelled body to CallbackCancelledError", async () => {
    const { client, fetchMock } = stubbedClient([
      jsonResponse(410, { error: "cancelled" }),
    ]);
    const err = await client
      .callback("cb-token", { approved: true })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CallbackCancelledError);
    expect(err).toMatchObject({ token: "cb-token" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // The server's 409 body is `already_completed`, not `conflict`, so the typed
  // error is keyed on the 409 status rather than the body string.
  it("maps a 409 Conflict to a terminal CallbackConflictError", async () => {
    const canonical = stubbedClient([
      jsonResponse(409, { error: "already_completed" }),
    ]);
    await expect(
      canonical.client.callback("cb-token", { ok: true }),
    ).rejects.toBeInstanceOf(CallbackConflictError);
    expect(canonical.fetchMock).toHaveBeenCalledTimes(1);

    const unrecognizedBody = stubbedClient([
      jsonResponse(409, { error: "Conflict" }),
    ]);
    await expect(
      unrecognizedBody.client.callback("cb-token", {}),
    ).rejects.toBeInstanceOf(CallbackConflictError);
  });

  it("leaves non-410/409 outcomes unchanged (200/404/400 return; 5xx retries)", async () => {
    const ok = stubbedClient([jsonResponse(200, { ok: true })]);
    await expect(
      ok.client.callback("cb-token", { approved: true }),
    ).resolves.toEqual({ ok: true });

    const notFound = stubbedClient([jsonResponse(404, { error: "not_found" })]);
    await expect(notFound.client.callback("cb-token", {})).resolves.toEqual({
      error: "not_found",
    });

    const invalid = stubbedClient([
      jsonResponse(400, {
        error: "validation_failed",
        details: [{ message: "bad" }],
      }),
    ]);
    await expect(invalid.client.callback("cb-token", {})).resolves.toEqual({
      error: "validation_failed",
      details: [{ message: "bad" }],
    });

    const transient = stubbedClient([
      jsonResponse(500, { error: "boom" }),
      jsonResponse(200, { ok: true }),
    ]);
    await expect(transient.client.callback("cb-token", {})).resolves.toEqual({
      ok: true,
    });
    expect(transient.fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("callback delivery error exports", () => {
  it("callback delivery errors are reachable from both public barrels", async () => {
    const root = await import("../index");
    const runner = await import("../runner/index");
    expect(root.CallbackGoneError).toBe(CallbackGoneError);
    expect(runner.CallbackGoneError).toBe(CallbackGoneError);
    expect(root.CallbackExpiredError).toBe(CallbackExpiredError);
    expect(runner.CallbackExpiredError).toBe(CallbackExpiredError);
    expect(root.CallbackCancelledError).toBe(CallbackCancelledError);
    expect(runner.CallbackCancelledError).toBe(CallbackCancelledError);
    expect(root.CallbackConflictError).toBe(CallbackConflictError);
    expect(runner.CallbackConflictError).toBe(CallbackConflictError);
  });
});

describe("RestClient checkpoint", () => {
  it("does not invent checkpoint success after a transient response and lease conflict", async () => {
    const { client, fetchMock } = stubbedClient([
      jsonResponse(503, { error: "unavailable" }),
      jsonResponse(409, { error: "lease_conflict" }),
    ]);

    await expect(
      client.checkpoint("exec-1", {
        lease_token: "lease-1",
        operation: {
          name: "charge",
          type: "step",
          status: "completed",
          result: 42,
        },
      }),
    ).rejects.toBeInstanceOf(LeaseConflictError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends timeout_seconds in the checkpoint request body", async () => {
    const { client, fetchMock } = stubbedClient([
      jsonResponse(200, {
        ok: true,
        operation: {
          name: "approval",
          type: "callback",
          status: "pending",
          timeout_seconds: 60,
        },
      }),
    ]);

    await client.checkpoint("exec-1", {
      lease_token: "lease-1",
      operation: {
        name: "approval",
        type: "callback",
        status: "pending",
        timeout_seconds: 60,
      },
    });

    const body = await sentBody(fetchMock);
    expect(body.operation).toMatchObject({ timeout_seconds: 60 });
    // The server owns deadline stamping: the SDK must not send expires_at on v1.
    expect(body.operation).not.toHaveProperty("expires_at");
  });

  it("sends error_metadata under its exact wire key", async () => {
    const { client, fetchMock } = stubbedClient([
      jsonResponse(200, {
        ok: true,
        operation: { name: "flaky", type: "step", status: "failed" },
      }),
    ]);

    await client.checkpoint("exec-1", {
      lease_token: "lease-1",
      operation: {
        name: "flaky",
        type: "step",
        status: "failed",
        error_metadata: { cause: "stale_authentication", statusCode: 401 },
      },
    });

    const body = await sentBody(fetchMock);
    // Pinned against the server schema: error_metadata is {cause, statusCode?}
    // — no `retryable`, which was dropped from the server spec.
    expect(body.operation).toMatchObject({
      error_metadata: { cause: "stale_authentication", statusCode: 401 },
    });
  });

  // A retriable failure (5xx, 408, 429, timeout, network) can happen after
  // the server committed the write, so running out of attempts means the
  // outcome is unknown, not that the write failed.
  it("reports an unknown outcome when retriable attempts run out", async () => {
    const { client } = stubbedClient([
      jsonResponse(503, { message: "unavailable" }),
      jsonResponse(503, { message: "unavailable" }),
      jsonResponse(503, { message: "unavailable" }),
    ]);

    await expect(
      client.checkpoint("exec-1", {
        lease_token: "lease-1",
        operation: { name: "charge", type: "step", status: "completed" },
      }),
    ).rejects.toBeInstanceOf(RequestOutcomeUnknownError);
  });

  // fetch rejects (undici: TypeError "fetch failed") on a reset connection or
  // DNS failure. The request may have reached the server, so running out of
  // attempts on it is the same unknown outcome as on a timeout.
  it("reports an unknown outcome when network error attempts run out", async () => {
    const { client, fetchMock } = stubbedClient([
      connectionReset(),
      connectionReset(),
      connectionReset(),
    ]);

    const error = await client
      .checkpoint("exec-1", {
        lease_token: "lease-1",
        operation: { name: "charge", type: "step", status: "completed" },
      })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(RequestOutcomeUnknownError);
    expect((error as Error).message).toMatch(/fetch failed: read ECONNRESET/);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("keeps a non-retriable rejection as an ordinary error", async () => {
    const { client } = stubbedClient([
      jsonResponse(400, { message: "bad request" }),
    ]);

    const error = await client
      .checkpoint("exec-1", {
        lease_token: "lease-1",
        operation: { name: "charge", type: "step", status: "completed" },
      })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(RequestOutcomeUnknownError);
  });
});

describe("RestClient release", () => {
  it("does not invent release success after a transient response and lease conflict", async () => {
    const { client, fetchMock } = stubbedClient([
      jsonResponse(503, { error: "unavailable" }),
      jsonResponse(409, { error: "lease_conflict" }),
    ]);

    await expect(
      client.release("exec-1", { lease_token: "lease-1", status: "completed" }),
    ).rejects.toBeInstanceOf(LeaseConflictError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends run_state under its exact wire keys", async () => {
    const { client, fetchMock } = stubbedClient([
      jsonResponse(200, { ok: true, done: false }),
    ]);

    await client.release("exec-1", {
      lease_token: "lease-1",
      status: "waiting",
      run_state: {
        status: "held",
        reason: "stale_authentication",
        detail: "auth-123",
      },
    });

    const body = await sentBody(fetchMock);
    // Pinned against the server schema: the ref field is `detail`, and the
    // reason must be the literal held-reason spelling — the server stores an
    // unrecognized reason but normalizes it away on read.
    expect(body.run_state).toEqual({
      status: "held",
      reason: "stale_authentication",
      detail: "auth-123",
    });
  });
});

describe("LeaseConflictError identity", () => {
  it("recognizes lease errors without mistaking names or clones for ownership loss", () => {
    const error = new LeaseConflictError("execution");
    expect(error).toBeInstanceOf(LeaseConflictError);
    expect(
      Object.assign(new Error("user error"), { name: "LeaseConflictError" }),
    ).not.toBeInstanceOf(LeaseConflictError);
    expect({ ...error }).not.toBeInstanceOf(LeaseConflictError);
    class SpecializedConflict extends LeaseConflictError {}
    expect(new SpecializedConflict("execution")).toBeInstanceOf(
      LeaseConflictError,
    );
    expect(error).not.toBeInstanceOf(SpecializedConflict);
  });
});

describe("checkpoint and release ownership", () => {
  const checkpointRequest = {
    lease_token: "lease-1",
    operation: {
      name: "charge",
      type: "step" as const,
      status: "completed" as const,
      result: 42,
    },
  };
  const checkpointResponse = {
    ok: true,
    operation: {
      ...checkpointRequest.operation,
      id: "server-operation",
      completed_at: "2026-08-29T00:00:00.000Z",
    },
  };

  describe.each([
    [
      "checkpoint",
      (client: RestClient) => client.checkpoint("exec-1", checkpointRequest),
      checkpointResponse,
    ],
    [
      "release",
      (client: RestClient) =>
        client.release("exec-1", {
          lease_token: "lease-1",
          status: "completed",
        }),
      { ok: true, done: false },
    ],
  ])("%s", (_name, call, response) => {
    it.each([false, undefined] as const)(
      "surfaces a first-attempt conflict with retry setting %s",
      async (httpRetry) => {
        const { client, fetchMock } = stubbedClient(
          [jsonResponse(409, { error: "lease_conflict" })],
          { httpRetry },
        );
        await expect(call(client)).rejects.toBeInstanceOf(LeaseConflictError);
        expect(fetchMock).toHaveBeenCalledTimes(1);
      },
    );

    // A reset can follow a committed write as a 5xx can, so the retry's 409
    // must not be read as success either.
    it("surfaces a conflict that follows a connection reset", async () => {
      const { client, fetchMock } = stubbedClient([
        connectionReset(),
        jsonResponse(409, { error: "lease_conflict" }),
      ]);
      await expect(call(client)).rejects.toBeInstanceOf(LeaseConflictError);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("returns the actual server response after a successful retry", async () => {
      const { client, fetchMock } = stubbedClient([
        jsonResponse(503, { error: "unavailable" }),
        jsonResponse(200, response),
      ]);
      await expect(call(client)).resolves.toEqual(response);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });
});

describe("lease conflicts through the tick lifecycle", () => {
  it.each([
    [
      "wait",
      async (ctx: DurableContext) => {
        await ctx.wait("wait", 60);
      },
    ],
    [
      "callback",
      async (ctx: DurableContext) => {
        await ctx.createCallback("callback");
      },
    ],
    [
      "retrying step",
      async (ctx: DurableContext) => {
        await ctx.step("step", async () => {
          throw new Error("user failure");
        });
      },
    ],
    [
      "exhausted step",
      async (ctx: DurableContext) => {
        await ctx.step({
          name: "step",
          maxAttempts: 1,
          run: async () => {
            throw new Error("user failure");
          },
        });
      },
    ],
  ])(
    "does not release after a %s checkpoint loses ownership",
    async (_name, run) => {
      const memory = new MemoryClient();
      const { id } = await memory.create({ name: "conflict", input: {} });
      const { client, fetchMock } = stubbedClient([
        jsonResponse(200, await memory.checkout(id)),
        jsonResponse(503, { error: "unavailable" }),
        jsonResponse(409, { error: "lease_conflict" }),
      ]);

      await expect(
        runTick({ name: "conflict", run }, { client, executionId: id }),
      ).rejects.toBeInstanceOf(LeaseConflictError);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    },
  );

  it.each(["completed", "waiting", "failed"] as const)(
    "does not retry a rejected %s release as a failed release",
    async (status) => {
      const memory = new MemoryClient();
      const { id } = await memory.create({ name: "conflict", input: {} });
      const checkout = await memory.checkout(id);
      assert(checkout.leased);
      if (status === "waiting") {
        await memory.checkpoint(id, {
          lease_token: checkout.lease_token,
          operation: {
            name: "wait",
            type: "wait",
            status: "pending",
            duration_seconds: 60,
          },
        });
      }
      const { client, fetchMock } = stubbedClient([
        jsonResponse(200, await memory.checkout(id)),
        jsonResponse(503, { error: "unavailable" }),
        jsonResponse(409, { error: "lease_conflict" }),
      ]);

      await expect(
        runTick(
          {
            name: "conflict",
            run: async (ctx) => {
              if (status === "waiting") await ctx.wait("wait", 60);
              if (status === "failed") throw new Error("user failure");
              return 42;
            },
          },
          { client, executionId: id },
        ),
      ).rejects.toBeInstanceOf(LeaseConflictError);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(
        await (fetchMock.mock.calls[1][0] as Request).json(),
      ).toMatchObject({ status });
    },
  );

  it("stops after a rejected checkpoint without writing failure or starting the next step", async () => {
    const memory = new MemoryClient();
    const { id } = await memory.create({ name: "conflict", input: {} });
    const checkout = await memory.checkout(id);
    const { client, fetchMock } = stubbedClient([
      jsonResponse(200, checkout),
      jsonResponse(503, { error: "unavailable" }),
      jsonResponse(409, { error: "lease_conflict" }),
    ]);
    const nextStep = vi.fn(async () => "must not run");

    await expect(
      runTick(
        {
          name: "conflict",
          run: async (ctx) => {
            await ctx.step("first", async () => 42);
            return ctx.step("next", nextStep);
          },
        },
        { client, executionId: id },
      ),
    ).rejects.toBeInstanceOf(LeaseConflictError);

    expect(nextStep).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

describe("RestClient capability header", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("checkout sends the wire-version header alongside the capabilities", async () => {
    const { client, fetchMock } = stubbedClient([
      jsonResponse(200, { leased: false }),
    ]);
    await client.checkout("exec-1");

    const headers = sentHeaders(fetchMock);
    expect(headers.get(WIRE_VERSION_HEADER)).toBe(String(SDK_WIRE_VERSION_MAX));

    // The exact wire value: the server splits it on commas.
    expect(headers.get(CAPABILITY_HEADER)).toBe(
      "presigned-result-v1, deferred-read-retry-v1",
    );
  });

  it("disabling the presigned capability keeps the read-retry capability and the wire-version header", async () => {
    const { client, fetchMock } = stubbedClient(
      [jsonResponse(200, { leased: false })],
      { disablePresignedCapability: true },
    );
    await client.checkout("exec-1");

    const headers = sentHeaders(fetchMock);
    expect(headers.get(WIRE_VERSION_HEADER)).toBe(String(SDK_WIRE_VERSION_MAX));
    expect(headers.get(CAPABILITY_HEADER)).toBe("deferred-read-retry-v1");
  });

  it("fetchDeferred sends the capabilities too", async () => {
    const { client, fetchMock } = stubbedClient([
      jsonResponse(200, { fields: {} }),
    ]);
    await client.fetchDeferred("exec-1", "op-1", "lease-1");

    expect(sentHeaders(fetchMock).get(CAPABILITY_HEADER)).toBe(
      "presigned-result-v1, deferred-read-retry-v1",
    );
  });
});

describe("RestClient notification URL", () => {
  it("sends notificationUrl as the resume_url of every checkout", async () => {
    const { client, fetchMock } = stubbedClient(
      [jsonResponse(200, { leased: false })],
      { notificationUrl: "https://my-app.example.com/durable/resume" },
    );

    await client.checkout("exec-1", { lease_token: "lease-1" });

    expect(await sentBody(fetchMock)).toEqual({
      lease_token: "lease-1",
      resume_url: "https://my-app.example.com/durable/resume",
    });
  });
});

describe("RestClient fetchDeferred", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("maps a 404 to a terminal ResultNotFoundError without retrying", async () => {
    const { client, fetchMock } = stubbedClient([
      jsonResponse(404, { error: "not_found" }),
    ]);

    await expect(
      client.fetchDeferred("exec-1", "op-1", "lease-1"),
    ).rejects.toBeInstanceOf(ResultNotFoundError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries a transient 500 and resolves the field bag", async () => {
    const { client, fetchMock } = stubbedClient([
      jsonResponse(500, { error: "boom" }),
      jsonResponse(200, { fields: { big: "value" } }),
    ]);

    await expect(
      client.fetchDeferred("exec-1", "op-1", "lease-1"),
    ).resolves.toEqual({ fields: { big: "value" } });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // A 5xx, a 408, a 429, a timeout or a network error says nothing about
  // whether the result still exists, so the error is one the tick can end on
  // without failing the execution.
  it.each([502, 503, 408, 429])(
    "throws DeferredReadUnavailableError when every attempt ends on a %i",
    async (status) => {
      const { client, fetchMock } = stubbedClient([
        jsonResponse(status, { error: "boom" }),
        jsonResponse(status, { error: "boom" }),
        jsonResponse(status, { error: "boom" }),
      ]);

      const error = await client
        .fetchDeferred("exec-1", "op-1", "lease-1")
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(DeferredReadUnavailableError);
      expect(error).toMatchObject({
        name: "DeferredReadUnavailableError",
        executionId: "exec-1",
        operationId: "op-1",
        attempts: 3,
      });
      expect((error as Error).message).toContain(
        'Last error: {"error":"boom"}',
      );
      expect(fetchMock).toHaveBeenCalledTimes(3);
    },
  );

  it("throws DeferredReadUnavailableError when every attempt fails in transport", async () => {
    const { client, fetchMock } = stubbedClient([
      connectionReset(),
      connectionReset(),
      connectionReset(),
    ]);

    await expect(
      client.fetchDeferred("exec-1", "op-1", "lease-1"),
    ).rejects.toBeInstanceOf(DeferredReadUnavailableError);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("throws DeferredReadUnavailableError when every attempt times out", async () => {
    vi.useFakeTimers();
    try {
      const { client, fetchMock } = stubbedClient([stall(), stall(), stall()]);

      const assertion = expect(
        client.fetchDeferred("exec-1", "op-1", "lease-1"),
      ).rejects.toBeInstanceOf(DeferredReadUnavailableError);
      // 3 attempts x 30s plus the stub's ~1ms backoff.
      await vi.advanceTimersByTimeAsync(95_000);
      await assertion;

      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("throws DeferredReadUnavailableError after one attempt when retries are disabled", async () => {
    const { client, fetchMock } = stubbedClient(
      [jsonResponse(502, { error: "boom" })],
      { httpRetry: false },
    );

    await expect(
      client.fetchDeferred("exec-1", "op-1", "lease-1"),
    ).rejects.toMatchObject({
      name: "DeferredReadUnavailableError",
      attempts: 1,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([400, 401, 409, 422])(
    "keeps a %i as an ordinary error without retrying",
    async (status) => {
      const { client, fetchMock } = stubbedClient([
        jsonResponse(status, { error: "rejected" }),
      ]);

      const error = await client
        .fetchDeferred("exec-1", "op-1", "lease-1")
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(DeferredReadUnavailableError);
      expect((error as Error).message).toBe(
        'fetchDeferred failed: {"error":"rejected"}',
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );
});

describe("RestClient fetchDeferred for a result the server could not decode", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const errorBody = (code: string) => ({
    errors: [
      {
        status: "500",
        code,
        title: "Internal Server Error",
        detail: "The stored result of operation op-1 could not be decoded.",
      },
    ],
  });

  it("maps a 500 with the stored-result-corrupt code to a terminal ResultCorruptError", async () => {
    const { client, fetchMock } = stubbedClient([
      jsonResponse(500, errorBody("stored-result-corrupt")),
    ]);

    const error = await client
      .fetchDeferred("exec-1", "op-1", "lease-1")
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ResultCorruptError);
    expect(error).toMatchObject({
      kind: "unreadable_on_server",
      executionId: "exec-1",
      operationId: "op-1",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries a 500 with another code", async () => {
    const { client, fetchMock } = stubbedClient([
      jsonResponse(500, errorBody("internal-server-error")),
      jsonResponse(500, errorBody("internal-server-error")),
      jsonResponse(500, errorBody("internal-server-error")),
    ]);

    await expect(
      client.fetchDeferred("exec-1", "op-1", "lease-1"),
    ).rejects.toBeInstanceOf(DeferredReadUnavailableError);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

describe("RestClient fetchDeferred for a client without presigned-result-v1", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // The server answers 502 when the result is over the size it returns
  // inline. The size is the same on every tick, so a retry cannot pass.
  it("keeps the size limit 502 as an ordinary error without retrying", async () => {
    const body = {
      error: "result_too_large_for_legacy_sdk",
      message: "Externalized result exceeds the legacy-SDK ceiling.",
      uncompressed_size: 7_000_000,
      max_size_for_legacy_sdk: 1_048_576,
      min_sdk_version: "0.4.0",
    };
    const { client, fetchMock } = stubbedClient([jsonResponse(502, body)], {
      disablePresignedCapability: true,
    });

    const error = await client
      .fetchDeferred("exec-1", "op-1", "lease-1")
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(DeferredReadUnavailableError);
    expect((error as Error).message).toContain(
      "Remove the disablePresignedCapability option",
    );
    expect((error as Error).message).toContain(
      `Server response: ${JSON.stringify(body)}`,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("DeferredReadUnavailableError export", () => {
  it("is reachable from both public barrels", async () => {
    const root = await import("../index");
    const runner = await import("../runner/index");
    expect(root.DeferredReadUnavailableError).toBe(
      DeferredReadUnavailableError,
    );
    expect(runner.DeferredReadUnavailableError).toBe(
      DeferredReadUnavailableError,
    );
  });
});

describe("RestClient transport failures", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // Retried like a 5xx: a reset is as transient, and a retry after a write
  // that did commit is caught the same way (a 409 on checkpoint or release).
  it.each(EVERY_REQUEST)(
    "%s retries a connection reset and returns the next response",
    async (_operation, call) => {
      const { client, fetchMock } = stubbedClient([
        connectionReset(),
        jsonResponse(200, { ok: true }),
      ]);

      await expect(call(client)).resolves.toEqual({ ok: true });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );

  // The connection can also drop after the headers arrive, while the body is
  // still being read.
  it.each(EVERY_REQUEST)(
    "%s retries a response cut off mid-body and returns the next response",
    async (_operation, call) => {
      const { client, fetchMock } = stubbedClient([
        bodyCutOff(),
        jsonResponse(200, { ok: true }),
      ]);

      await expect(call(client)).resolves.toEqual({ ok: true });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );

  it.each(EVERY_REQUEST)(
    "%s reports the transport failure once every attempt has failed",
    async (operation, call) => {
      const { client, fetchMock } = stubbedClient([
        connectionReset(),
        bodyCutOff(),
        connectionReset(),
      ]);

      const error = await call(client).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(Error);
      expect(error instanceof RequestOutcomeUnknownError).toBe(
        DURABLE_WRITES.has(operation),
      );
      // The cause carries the detail; "fetch failed" alone names nothing.
      expect((error as Error).message).toMatch(
        new RegExp(
          `${operation} transport failure: fetch failed: read ECONNRESET`,
        ),
      );
      expect(fetchMock).toHaveBeenCalledTimes(3);
    },
  );

  it("reports a single unknown outcome when retries are disabled", async () => {
    const { client, fetchMock } = stubbedClient([connectionReset()], {
      httpRetry: false,
    });

    await expect(
      client.checkpoint("exec-1", {
        lease_token: "lease-1",
        operation: CHECKPOINT_OPERATION,
      }),
    ).rejects.toBeInstanceOf(RequestOutcomeUnknownError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not release as failed when a checkpoint response is cut off on every attempt", async () => {
    // The checkpoint may have committed, so the tick must stop rather than
    // release the run as failed over a result the server saved.
    const memory = new MemoryClient();
    const { id } = await memory.create({ name: "cut-off", input: {} });
    const { client, fetchMock } = stubbedClient([
      jsonResponse(200, await memory.checkout(id)),
      bodyCutOff(),
      bodyCutOff(),
      bodyCutOff(),
    ]);

    await expect(
      runTick(
        {
          name: "cut-off",
          run: async (ctx) => ctx.step("first", async () => 42),
        },
        { client, executionId: id },
      ),
    ).rejects.toBeInstanceOf(RequestOutcomeUnknownError);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});

describe("RestClient per-attempt request timeout", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  // 3 attempts x 30s plus the stub's ~1ms backoff, so one advance walks the
  // whole loop however many attempts it ends up making.
  const DRAIN_EVERY_ATTEMPT_MILLISECONDS = 95_000;

  it.each(EVERY_REQUEST)(
    "%s retries a stalled request and only fails once every attempt has timed out",
    async (operation, call) => {
      vi.useFakeTimers();
      const { client, fetchMock } = stubbedClient([stall(), stall(), stall()]);

      const result = call(client);
      // Named so a stalled checkpoint is distinguishable from a stalled
      // release in a log, and matched so the assertion can't pass on an
      // unrelated throw.
      const assertion = expect(result).rejects.toThrow(
        new RegExp(`${operation} request timed out after 30s`),
      );
      await vi.advanceTimersByTimeAsync(DRAIN_EVERY_ATTEMPT_MILLISECONDS);
      await assertion;

      expect(fetchMock).toHaveBeenCalledTimes(3);
    },
  );

  it("recovers when a stalled attempt is followed by a success", async () => {
    vi.useFakeTimers();
    const { client, fetchMock } = stubbedClient([
      stall(),
      jsonResponse(200, { leased: false }),
    ]);

    const result = client.checkout("exec-1");
    const assertion = expect(result).resolves.toEqual({ leased: false });
    await vi.advanceTimersByTimeAsync(DRAIN_EVERY_ATTEMPT_MILLISECONDS);
    await assertion;

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      "checkpoint",
      (client: RestClient) =>
        client.checkpoint("exec-1", {
          lease_token: "lease-1",
          operation: CHECKPOINT_OPERATION,
        }),
    ],
    [
      "release",
      (client: RestClient) =>
        client.release("exec-1", {
          lease_token: "lease-1",
          status: "completed",
        }),
    ],
  ])(
    "surfaces an ambiguous %s outcome when a timeout is followed by a conflict",
    async (_name, call) => {
      vi.useFakeTimers();
      const { client, fetchMock } = stubbedClient([
        stall(),
        jsonResponse(409, { error: "lease_conflict" }),
      ]);

      const assertion = expect(call(client)).rejects.toBeInstanceOf(
        LeaseConflictError,
      );
      await vi.advanceTimersByTimeAsync(DRAIN_EVERY_ATTEMPT_MILLISECONDS);
      await assertion;
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );

  it("does not absorb a wire-version mismatch that arrives after a stalled attempt", async () => {
    // Only the timeout's own abort is swallowed; a throw from inside the
    // attempt must still escape on the spot.
    vi.useFakeTimers();
    const { client, fetchMock } = stubbedClient([
      stall(),
      jsonResponse(426, { code: "wire-version-mismatch" }),
    ]);

    const result = client.checkout("exec-1");
    const assertion = expect(result).rejects.toBeInstanceOf(
      WireVersionMismatchError,
    );
    await vi.advanceTimersByTimeAsync(DRAIN_EVERY_ATTEMPT_MILLISECONDS);
    await assertion;

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not mistake a real failure that surfaces while the timer is firing for a timeout", async () => {
    // The timer having fired only means the deadline passed; it does not make
    // whatever error arrived the timer's abort. A transport failure landing in
    // that window is retried and reported as that failure, not as a
    // synthetic timeout.
    vi.useFakeTimers();
    const reset = () => stall(new Error("connection reset"));
    const { client, fetchMock } = stubbedClient([reset(), reset(), reset()]);

    const result = client.checkout("exec-1");
    const assertion = result.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(DRAIN_EVERY_ATTEMPT_MILLISECONDS);
    const error = await assertion;

    expect(error).toBeInstanceOf(RequestOutcomeUnknownError);
    expect((error as Error).message).toMatch(/connection reset/);
    expect((error as Error).message).not.toMatch(/timed out/);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("retries a response whose body stalls and reports it as a timeout", async () => {
    // The timer covers reading the body too, and aborting that read is the
    // same timeout as aborting before the headers, not a transport failure.
    vi.useFakeTimers();
    const { client, fetchMock } = stubbedClient([
      bodyStall(),
      bodyStall(),
      bodyStall(),
    ]);

    const result = client.checkout("exec-1");
    const assertion = result.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(DRAIN_EVERY_ATTEMPT_MILLISECONDS);
    const error = await assertion;

    expect(error).toBeInstanceOf(RequestOutcomeUnknownError);
    expect((error as Error).message).toMatch(
      /checkout request timed out after 30s/,
    );
    expect((error as Error).message).not.toMatch(/transport_failure/);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves no pending timer behind after a settled request", async () => {
    // The AbortController is hand-rolled rather than AbortSignal.timeout()
    // precisely so the timer can be cleared; without that, every settled
    // request would leave one armed for the rest of its 30s.
    vi.useFakeTimers();
    const { client } = stubbedClient([jsonResponse(200, { leased: false })]);

    await client.checkout("exec-1");

    expect(vi.getTimerCount()).toBe(0);
  });

  it("retries a transient 500 with a fresh, unaborted signal per attempt", async () => {
    const { client, fetchMock } = stubbedClient([
      jsonResponse(500, { error: "boom" }),
      jsonResponse(200, { leased: false }),
    ]);

    await expect(client.checkout("exec-1")).resolves.toEqual({
      leased: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const firstSignal = sentSignal(fetchMock, 0);
    const secondSignal = sentSignal(fetchMock, 1);
    expect(firstSignal).not.toBe(secondSignal);
    expect(firstSignal?.aborted).toBe(false);
    expect(secondSignal?.aborted).toBe(false);
  });
});

describe("RestClient.claimDue", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("translates claimDue options to /api/v0/executions/lease and hides wire fields", async () => {
    const payload = {
      lease_token: "lease-batch-1",
      lease_expires_at: "2026-12-07T12:05:00.000Z",
      results: [
        {
          id: "exec-1",
          name: "reply",
          status: "waiting",
          input: { text: "hi" },
          metadata: { runId: "run-1" },
          inbox: "slack-replies",
          idempotency_key: "msg-1",
          wake_at: "2026-12-07T12:00:00.000Z",
          created_at: "2026-12-07T11:59:00.000Z",
        },
      ],
    };
    const { client, fetchMock } = stubbedClient([jsonResponse(200, payload)]);

    const response = await client.claimDue({
      namespace: "slack-replies",
      limit: 5,
      claimSeconds: 120,
    });

    expect(response).toEqual({
      items: [
        {
          executionId: "exec-1",
          claim: "lease-batch-1",
          name: "reply",
          metadata: { runId: "run-1" },
        },
      ],
    });
    const request = fetchMock.mock.calls[0]![0] as Request;
    expect(request.method).toBe("POST");
    expect(request.url).toMatch(/\/api\/v0\/executions\/lease$/);
    expect(await sentBody(fetchMock)).toEqual({
      inbox: "slack-replies",
      lease_limit: 5,
      lease_seconds: 120,
    });
  });

  it("returns empty items when nothing is due", async () => {
    const empty = {
      lease_token: null,
      lease_expires_at: null,
      results: [],
    };
    const { client } = stubbedClient([jsonResponse(200, empty)]);

    await expect(
      client.claimDue({ namespace: "slack-replies" }),
    ).resolves.toEqual({ items: [] });
  });

  it("reports RequestOutcomeUnknownError when retriable failures exhaust", async () => {
    const { client, fetchMock } = stubbedClient([
      jsonResponse(503, { message: "unavailable" }),
      jsonResponse(503, { message: "unavailable" }),
      jsonResponse(503, { message: "unavailable" }),
    ]);

    await expect(
      client.claimDue({ namespace: "slack-replies" }),
    ).rejects.toBeInstanceOf(RequestOutcomeUnknownError);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("propagates a non-retriable 400 without retrying", async () => {
    const { client, fetchMock } = stubbedClient([
      jsonResponse(400, { message: "invalid inbox" }),
    ]);

    const error = await client
      .claimDue({ namespace: "" })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(RequestOutcomeUnknownError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps a caller abort with a custom reason as a cancel", async () => {
    const shutdown = new Error("shutting down");
    const controller = new AbortController();
    const fetchMock = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const signal =
            init?.signal ??
            (_input instanceof Request ? _input.signal : undefined);
          signal?.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const client = new RestClient({
      baseUrl: "http://localhost:3999",
      httpRetry: {
        maxAttempts: 3,
        baseDelayMs: 1,
        maxDelayMs: 1,
        jitterFactor: 0,
      },
    });

    const pending = client.claimDue({
      namespace: "slack-replies",
      signal: controller.signal,
    });
    controller.abort(shutdown);

    await expect(pending).rejects.toBe(shutdown);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
