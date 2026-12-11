/**
 * Error classes for the Durable Execution SDK.
 */

export class DuplicateNameError extends Error {
  constructor(name: string) {
    super(
      `Duplicate operation name: "${name}". Each step/wait/callback must have a unique name.`,
    );
    this.name = "DuplicateNameError";
  }
}

export class NestedStepError extends Error {
  constructor(innerName: string, outerName: string | null) {
    super(
      `Cannot nest step "${innerName}" inside step "${outerName}". ` +
        `Steps must be flat. Use separate steps and pass data between them.`,
    );
    this.name = "NestedStepError";
  }
}

export class SuspendInsideStepError extends Error {
  constructor(
    type: "wait" | "callback",
    name: string,
    stepName: string | null,
  ) {
    super(
      `Cannot call ${type}("${name}") inside step "${stepName}". ` +
        `Waits and callbacks must be at the top level, not inside steps.`,
    );
    this.name = "SuspendInsideStepError";
  }
}

export class StepExhaustedError extends Error {
  constructor(name: string, cause: unknown) {
    super(`Step "${name}" exhausted all retry attempts.`, { cause });
    this.name = "StepExhaustedError";
  }
}

const LEASE_CONFLICT_SYMBOL = Symbol.for(
  "@zapier/zapier-durable/LeaseConflictError",
);

export class LeaseConflictError extends Error {
  static [Symbol.hasInstance](error: unknown): boolean {
    if (this !== LeaseConflictError) {
      return Function.prototype[Symbol.hasInstance].call(this, error);
    }
    return error instanceof Error && LEASE_CONFLICT_SYMBOL in error;
  }

  constructor(executionId: string) {
    super(
      `Lease conflict for execution "${executionId}". Ownership could not be established; any prior write outcome is unknown.`,
    );
    this.name = "LeaseConflictError";
    Object.defineProperty(this, LEASE_CONFLICT_SYMBOL, { value: true });
  }
}

/**
 * Thrown when a request to the durable server ran out of attempts on a
 * retriable failure (timeout, network error, 5xx, 408, 429). The server may
 * or may not have applied it: a response can be lost after the write
 * commits. The tick must stop without writing anything else, so a later tick
 * replays whatever the server actually saved.
 */
const REQUEST_OUTCOME_UNKNOWN_SYMBOL = Symbol.for(
  "@zapier/zapier-durable/RequestOutcomeUnknownError",
);

export class RequestOutcomeUnknownError extends Error {
  // Like LeaseConflictError: each entry point bundles its own copy of this
  // class, and the runner must recognize one thrown by the other copy.
  static [Symbol.hasInstance](error: unknown): boolean {
    if (this !== RequestOutcomeUnknownError) {
      return Function.prototype[Symbol.hasInstance].call(this, error);
    }
    return error instanceof Error && REQUEST_OUTCOME_UNKNOWN_SYMBOL in error;
  }

  constructor(operation: string, attempts: number, lastError: string) {
    super(
      `${operation} outcome unknown after ${attempts} attempt(s); the server may or may not have applied it. Last error: ${lastError}`,
    );
    this.name = "RequestOutcomeUnknownError";
    Object.defineProperty(this, REQUEST_OUTCOME_UNKNOWN_SYMBOL, {
      value: true,
    });
  }
}

/**
 * Thrown when the stored result of a completed step could not be read for a
 * reason that may pass: the read ran out of attempts on a timeout, a network
 * error, or a retriable status (5xx, 408, 429). The result is not known to be
 * lost. The tick must stop without writing anything else and without
 * releasing the execution, so a later tick can read the result again.
 */
const DEFERRED_READ_UNAVAILABLE_SYMBOL = Symbol.for(
  "@zapier/zapier-durable/DeferredReadUnavailableError",
);

export class DeferredReadUnavailableError extends Error {
  readonly executionId: string;
  readonly operationId: string;
  readonly attempts: number;

  // Like LeaseConflictError: each entry point bundles its own copy of this
  // class, and the context must recognize one thrown by the other copy.
  static [Symbol.hasInstance](error: unknown): boolean {
    if (this !== DeferredReadUnavailableError) {
      return Function.prototype[Symbol.hasInstance].call(this, error);
    }
    return error instanceof Error && DEFERRED_READ_UNAVAILABLE_SYMBOL in error;
  }

  constructor(args: {
    executionId: string;
    operationId: string;
    attempts: number;
    lastError: string;
  }) {
    super(
      `Could not read the stored result of operation ${args.operationId} after ` +
        `${args.attempts} ${args.attempts === 1 ? "attempt" : "attempts"}. ` +
        `This tick ends without releasing the execution, so a later tick can ` +
        `read the result again. Last error: ${args.lastError}`,
    );
    this.name = "DeferredReadUnavailableError";
    this.executionId = args.executionId;
    this.operationId = args.operationId;
    this.attempts = args.attempts;
    Object.defineProperty(this, DEFERRED_READ_UNAVAILABLE_SYMBOL, {
      value: true,
    });
  }
}

/**
 * Thrown when an operation name is reused with a different type (e.g., step vs wait).
 * This can only happen with non-deterministic control flow - which the DeterminismGuard
 * should catch first. If user somehow bypasses the guard (unguarded non-determinism source),
 * catching this error and continuing could lead to invalid state. In practice, the guard
 * catches common sources (Date.now, Math.random, etc.) before this error is reachable.
 */
export class OperationTypeMismatchError extends Error {
  constructor(name: string, expected: string, actual: string) {
    super(
      `Operation "${name}" was previously recorded as type "${actual}" but is now called as "${expected}". ` +
        `This indicates non-deterministic control flow.`,
    );
    this.name = "OperationTypeMismatchError";
  }
}

/**
 * Result exceeded the documented size limit. Surfaced from a 413 on
 * checkpoint. Sizes/ratio/guidance mirror the structured 413 body so
 * callers can build accurate user-facing messages. Terminal — the SDK
 * does not retry.
 */
export class ResultTooLargeError extends Error {
  readonly kind: "uncompressed_exceeds_limit" | "compressed_exceeds_limit";
  readonly operationName: string;
  readonly resultSizeBytes: number;
  readonly resultSizeAfterCompressionBytes: number;
  readonly maxSizeBytes: number;
  readonly maxSizeAfterCompressionBytes: number;
  readonly compressionRatio: number;
  readonly guidance: string;
  readonly docsUrl?: string;
  readonly correlationId?: string;

  constructor(args: {
    message: string;
    kind: "uncompressed_exceeds_limit" | "compressed_exceeds_limit";
    operationName: string;
    resultSizeBytes: number;
    resultSizeAfterCompressionBytes: number;
    maxSizeBytes: number;
    maxSizeAfterCompressionBytes: number;
    compressionRatio: number;
    guidance: string;
    docsUrl?: string;
    correlationId?: string;
  }) {
    super(args.message);
    this.name = "ResultTooLargeError";
    this.kind = args.kind;
    this.operationName = args.operationName;
    this.resultSizeBytes = args.resultSizeBytes;
    this.resultSizeAfterCompressionBytes = args.resultSizeAfterCompressionBytes;
    this.maxSizeBytes = args.maxSizeBytes;
    this.maxSizeAfterCompressionBytes = args.maxSizeAfterCompressionBytes;
    this.compressionRatio = args.compressionRatio;
    this.guidance = args.guidance;
    this.docsUrl = args.docsUrl;
    this.correlationId = args.correlationId;
  }
}

const RESULT_NOT_FOUND_SYMBOL = Symbol.for(
  "@zapier/zapier-durable/ResultNotFoundError",
);

/**
 * Externalized result's S3 object is missing — sentinel points to a key
 * that returned 404 (or a fetchDeferred fallback returned not-found).
 * Possible causes: lifecycle expiration with stale Postgres reference,
 * GDPR purge mid-replay, or a writer/reader binding inconsistency.
 * Terminal.
 */
export class ResultNotFoundError extends Error {
  readonly executionId?: string;
  readonly operationId?: string;
  readonly correlationId?: string;

  // Like LeaseConflictError: each entry point bundles its own copy of this
  // class, and the context must recognize one a RestClient from the other
  // copy threw.
  static [Symbol.hasInstance](error: unknown): boolean {
    if (this !== ResultNotFoundError) {
      return Function.prototype[Symbol.hasInstance].call(this, error);
    }
    return error instanceof Error && RESULT_NOT_FOUND_SYMBOL in error;
  }

  constructor(
    message: string,
    args: {
      executionId?: string;
      operationId?: string;
      correlationId?: string;
    } = {},
  ) {
    super(message);
    this.name = "ResultNotFoundError";
    this.executionId = args.executionId;
    this.operationId = args.operationId;
    this.correlationId = args.correlationId;
    Object.defineProperty(this, RESULT_NOT_FOUND_SYMBOL, { value: true });
  }
}

/**
 * Externalized result failed integrity verification. `kind` discriminates
 * the failure mode so callers can branch on it for diagnostics. Terminal —
 * the SDK does not retry, since retry would surface the same corruption.
 * `unreadable_on_server` is the server's report that the bytes it read
 * failed its checksum or would not decode.
 */
export class ResultCorruptError extends Error {
  readonly kind:
    | "checksum_mismatch"
    | "decompress_error"
    | "zstd_version_mismatch"
    | "envelope_sig_invalid"
    | "unreadable_on_server";
  readonly executionId?: string;
  readonly operationId?: string;
  readonly correlationId?: string;

  constructor(
    message: string,
    args: {
      kind:
        | "checksum_mismatch"
        | "decompress_error"
        | "zstd_version_mismatch"
        | "envelope_sig_invalid"
        | "unreadable_on_server";
      executionId?: string;
      operationId?: string;
      correlationId?: string;
    },
  ) {
    super(message);
    this.name = "ResultCorruptError";
    this.kind = args.kind;
    this.executionId = args.executionId;
    this.operationId = args.operationId;
    this.correlationId = args.correlationId;
  }
}

/**
 * Thrown when an operation name starts with a reserved prefix used by the
 * SDK for internal dormancy tracker bookkeeping. Without this guard, a
 * user-named operation could collide with a synthetic tracker id (e.g.
 * the checkpoint protectors registered in the step and wait paths) and
 * cause the synthetic worker's complete() to terminate the user's
 * operation prematurely.
 */
export class ReservedOperationNameError extends Error {
  constructor(name: string, prefix: string) {
    super(
      `Operation name "${name}" uses the reserved prefix "${prefix}" -- ` +
        `this prefix is used by the SDK for internal bookkeeping. ` +
        `Pick a different name.`,
    );
    this.name = "ReservedOperationNameError";
  }
}

/**
 * Thrown when user code starts a durable operation after its tick released
 * the lease. This happens when work outlives the run: for example, one
 * branch of a Promise.all rejects, the run ends, and another branch goes on
 * to its next step. The operation cannot be saved, so it must not run.
 */
const TICK_RELEASED_SYMBOL = Symbol.for(
  "@zapier/zapier-durable/TickReleasedError",
);

export class TickReleasedError extends Error {
  // Like LeaseConflictError: user code imports the main entry point, and the
  // runner that throws this is a separate bundled copy.
  static [Symbol.hasInstance](error: unknown): boolean {
    if (this !== TickReleasedError) {
      return Function.prototype[Symbol.hasInstance].call(this, error);
    }
    return error instanceof Error && TICK_RELEASED_SYMBOL in error;
  }

  constructor(name: string) {
    super(
      `Operation "${name}" started after this tick released its lease; it was not run.`,
    );
    this.name = "TickReleasedError";
    Object.defineProperty(this, TICK_RELEASED_SYMBOL, { value: true });
  }
}

/**
 * Checkout refused with 426: the execution was stamped with a wire_version
 * higher than this package advertises it understands (the
 * x-zapier-durable-wire-version header). Terminal — upgrade the SDK; the
 * runtime does not retry.
 */
export class WireVersionMismatchError extends Error {
  constructor(executionId: string) {
    super(
      `Execution "${executionId}" requires a newer SDK: its wire ` +
        `version exceeds the maximum this SDK understands.`,
    );
    this.name = "WireVersionMismatchError";
  }
}

/**
 * Checkout was refused because the execution is already terminal (server
 * responded 409 Conflict on a `completed` or `failed` execution). The common
 * cause is a duplicate event replayed against an inbox execution that already
 * finished: create matched the existing execution by (inbox, idempotencyKey),
 * but there is no tick left to run. Terminal — read the outcome with
 * `GET /api/v0/executions/{id}` rather than retrying.
 */
export class ExecutionTerminalError extends Error {
  readonly executionId: string;

  constructor(executionId: string) {
    super(
      `Execution "${executionId}" is already completed or failed and cannot ` +
        `be checked out.`,
    );
    this.name = "ExecutionTerminalError";
    this.executionId = executionId;
  }
}

/**
 * Create was refused because the `idempotencyKey` is already in use within the
 * inbox for a structurally different request (server responded 409 Conflict).
 * An identical re-create returns the existing execution instead. Terminal —
 * retrying sends the same conflicting body; pick a distinct key.
 */
export class IdempotencyConflictError extends Error {
  readonly inbox: string;
  readonly idempotencyKey: string;

  constructor(inbox: string, idempotencyKey: string) {
    super(
      `Idempotency key "${idempotencyKey}" in inbox "${inbox}" is already ` +
        `used by an execution created from a different request.`,
    );
    this.name = "IdempotencyConflictError";
    this.inbox = inbox;
    this.idempotencyKey = idempotencyKey;
  }
}

/**
 * Base class for terminal callback delivery failures where the server
 * responded 410 Gone. Callers that want to handle any "callback is gone"
 * outcome can catch this; callers that need the specific reason catch
 * {@link CallbackExpiredError} or {@link CallbackCancelledError}.
 */
export class CallbackGoneError extends Error {
  readonly token: string;

  constructor(token: string, message: string) {
    super(message);
    this.name = "CallbackGoneError";
    this.token = token;
  }
}

/**
 * Callback delivery was refused because the callback has expired and can no
 * longer be delivered (server responded 410 Gone with `error: "expired"`): a
 * gated callback past its server deadline, or a legacy callback that crossed
 * its advisory expiry while the deciding update ran. Terminal — the payload
 * was not recorded and the deliverer remains the source of truth; the SDK
 * does not retry.
 */
export class CallbackExpiredError extends CallbackGoneError {
  constructor(token: string) {
    super(
      token,
      `Callback "${token}" has expired and can no longer be delivered.`,
    );
    this.name = "CallbackExpiredError";
  }
}

/**
 * Callback delivery was refused because the run waiting on this callback was
 * cancelled (server responded 410 Gone with `error: "cancelled"`). The payload
 * was not recorded and the run stays cancelled. Terminal — retrying will not
 * help; the SDK does not retry.
 */
export class CallbackCancelledError extends CallbackGoneError {
  constructor(token: string) {
    super(
      token,
      `Callback "${token}" can no longer be delivered: the run was cancelled ` +
        `and the payload was not recorded.`,
    );
    this.name = "CallbackCancelledError";
  }
}

/**
 * Callback delivery conflicted with a settled state (server responded 409
 * Conflict): the callback already completed with a structurally different
 * payload, or it is otherwise no longer deliverable (a rare delivery-race
 * re-read where the row moved on or vanished). An idempotent, structurally
 * identical re-delivery returns 200 instead. Terminal — the SDK does not retry.
 *
 * Note: the server sends `{ error: "already_completed" }` as the 409 body; this
 * error is keyed on the 409 status, not that string, so the mapping holds
 * across all three server cases (different-payload, non-pending, vanished).
 */
export class CallbackConflictError extends Error {
  readonly token: string;

  constructor(token: string) {
    super(
      `Callback "${token}" could not be delivered: it was already settled ` +
        `(completed with a different payload, or no longer deliverable).`,
    );
    this.name = "CallbackConflictError";
    this.token = token;
  }
}

/**
 * A user-supplied value failed SDK-side validation before any checkpoint was
 * sent (e.g. an out-of-range or non-integer wait duration). Carries the
 * offending value. Terminal — a deterministic input error fails identically on
 * every replay, so the runtime does not retry.
 */
export class DurableValidationError extends Error {
  readonly value: unknown;

  constructor(value: unknown, message: string) {
    super(message);
    this.name = "DurableValidationError";
    this.value = value;
  }
}

/**
 * Check if an error is an SDK error that should NOT be retried.
 * Note: DeterminismViolation is checked separately in runner.ts.
 */
export function isSdkError(error: unknown): boolean {
  return (
    error instanceof DuplicateNameError ||
    error instanceof NestedStepError ||
    error instanceof SuspendInsideStepError ||
    error instanceof StepExhaustedError ||
    error instanceof LeaseConflictError ||
    error instanceof RequestOutcomeUnknownError ||
    error instanceof DeferredReadUnavailableError ||
    error instanceof OperationTypeMismatchError ||
    error instanceof ResultTooLargeError ||
    error instanceof ResultNotFoundError ||
    error instanceof ResultCorruptError ||
    error instanceof ReservedOperationNameError ||
    error instanceof TickReleasedError ||
    error instanceof WireVersionMismatchError ||
    error instanceof DurableValidationError ||
    error instanceof CallbackGoneError ||
    error instanceof CallbackConflictError ||
    error instanceof ExecutionTerminalError ||
    error instanceof IdempotencyConflictError
  );
}
