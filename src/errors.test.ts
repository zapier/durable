import { describe, it, expect, vi } from "vitest";
import {
  CallbackCancelledError,
  CallbackConflictError,
  CallbackExpiredError,
  CallbackGoneError,
  DeferredReadUnavailableError,
  DuplicateNameError,
  DurableValidationError,
  LeaseConflictError,
  NestedStepError,
  OperationTypeMismatchError,
  ResultCorruptError,
  ResultNotFoundError,
  ResultTooLargeError,
  StepExhaustedError,
  SuspendInsideStepError,
  TickReleasedError,
  isSdkError,
} from "./errors";

// Locks the "terminal — no user-step retry" contract for each error class.
// A future refactor that demotes one of these to retryable must update this
// test consciously, not silently.
describe("isSdkError", () => {
  it("classifies all SDK errors as terminal", () => {
    expect(isSdkError(new DuplicateNameError("step"))).toBe(true);
    expect(isSdkError(new NestedStepError("inner", "outer"))).toBe(true);
    expect(isSdkError(new SuspendInsideStepError("wait", "w", "step"))).toBe(
      true,
    );
    expect(isSdkError(new StepExhaustedError("step", new Error("x")))).toBe(
      true,
    );
    expect(isSdkError(new LeaseConflictError("exec-id"))).toBe(true);
    expect(
      isSdkError(
        new DeferredReadUnavailableError({
          executionId: "exec-id",
          operationId: "op-id",
          attempts: 3,
          lastError: "timeout",
        }),
      ),
    ).toBe(true);
    expect(
      isSdkError(new OperationTypeMismatchError("name", "step", "wait")),
    ).toBe(true);
    expect(
      isSdkError(
        new ResultTooLargeError({
          message: "too big",
          kind: "compressed_exceeds_limit",
          operationName: "fetch",
          resultSizeBytes: 60_000_000,
          resultSizeAfterCompressionBytes: 12_000_000,
          maxSizeBytes: 52_428_800,
          maxSizeAfterCompressionBytes: 10_485_760,
          compressionRatio: 0.2,
          guidance: "shrink it",
        }),
      ),
    ).toBe(true);
    expect(isSdkError(new ResultNotFoundError("missing"))).toBe(true);
    expect(
      isSdkError(new ResultCorruptError("bad", { kind: "checksum_mismatch" })),
    ).toBe(true);
    expect(isSdkError(new CallbackExpiredError("cb-token"))).toBe(true);
    expect(isSdkError(new CallbackCancelledError("cb-token"))).toBe(true);
    expect(isSdkError(new CallbackConflictError("cb-token"))).toBe(true);
  });

  it("classifies DurableValidationError as terminal and carries the value", () => {
    const err = new DurableValidationError(
      0.5,
      "Wait duration must be a whole number of seconds, got 0.5",
    );
    expect(isSdkError(err)).toBe(true);
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("DurableValidationError");
    expect(err.value).toBe(0.5);
  });

  it("does not classify generic errors", () => {
    expect(isSdkError(new Error("network"))).toBe(false);
    expect(isSdkError(new TypeError("type"))).toBe(false);
    expect(isSdkError("not an error")).toBe(false);
    expect(isSdkError(null)).toBe(false);
    expect(isSdkError(undefined)).toBe(false);
  });
});

describe("StepExhaustedError", () => {
  it("carries the underlying failure as the native Error cause", () => {
    const underlying = new TypeError("boom");
    const err = new StepExhaustedError("charge", underlying);

    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("StepExhaustedError");
    expect(err.message).toBe('Step "charge" exhausted all retry attempts.');
    // Set via super(message, { cause }), so it chains for native tooling.
    expect(err.cause).toBe(underlying);
  });

  it("accepts a non-error cause", () => {
    const err = new StepExhaustedError("charge", "boom");
    expect(err.cause).toBe("boom");
  });
});

describe("DeferredReadUnavailableError", () => {
  const args = {
    executionId: "exec-id",
    operationId: "op-id",
    attempts: 3,
    lastError: '{"error":"bad_gateway"}',
  };

  it("carries a stable name, the operation and the attempt count", () => {
    const err = new DeferredReadUnavailableError(args);

    expect(err).toBeInstanceOf(Error);
    // The hosted runner matches the tick's error on this exact name.
    expect(err.name).toBe("DeferredReadUnavailableError");
    expect(err.executionId).toBe("exec-id");
    expect(err.operationId).toBe("op-id");
    expect(err.attempts).toBe(3);
    expect(err.message).toBe(
      "Could not read the stored result of operation op-id after 3 attempts. " +
        "This tick ends without releasing the execution, so a later tick can " +
        'read the result again. Last error: {"error":"bad_gateway"}',
    );
  });

  it("says attempt in the singular for one attempt", () => {
    const err = new DeferredReadUnavailableError({ ...args, attempts: 1 });
    expect(err.message).toContain("after 1 attempt. ");
  });

  it("does not match an error that only has the same name", () => {
    const lookalike = Object.assign(new Error("mine"), {
      name: "DeferredReadUnavailableError",
    });
    expect(lookalike).not.toBeInstanceOf(DeferredReadUnavailableError);
  });
});

describe("callback delivery errors", () => {
  it("CallbackExpiredError carries the token and a stable name", () => {
    const err = new CallbackExpiredError("cb-token");
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(CallbackGoneError);
    expect(err.name).toBe("CallbackExpiredError");
    expect(err.token).toBe("cb-token");
    expect(err.message).toContain("cb-token");
  });

  it("CallbackCancelledError carries the token and a stable name", () => {
    const err = new CallbackCancelledError("cb-token");
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(CallbackGoneError);
    expect(err.name).toBe("CallbackCancelledError");
    expect(err.token).toBe("cb-token");
    expect(err.message).toContain("cb-token");
  });

  it("CallbackGoneError catches both expired and cancelled", () => {
    const expired = new CallbackExpiredError("t1");
    const cancelled = new CallbackCancelledError("t2");
    expect(expired).toBeInstanceOf(CallbackGoneError);
    expect(cancelled).toBeInstanceOf(CallbackGoneError);
    // CallbackConflictError (409) is not a 410 Gone
    expect(new CallbackConflictError("t3")).not.toBeInstanceOf(
      CallbackGoneError,
    );
  });

  it("CallbackConflictError carries the token and a stable name", () => {
    const err = new CallbackConflictError("cb-token");
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(CallbackGoneError);
    expect(err.name).toBe("CallbackConflictError");
    expect(err.token).toBe("cb-token");
    expect(err.message).toContain("cb-token");
  });
});

// Each package entry point bundles its own copy of errors.ts. User code
// imports the main entry point; the runner that throws is the other copy.
describe("errors thrown by another copy of the package", () => {
  it("still match instanceof", async () => {
    vi.resetModules();
    const other = await import("./errors");
    expect(other.TickReleasedError).not.toBe(TickReleasedError);

    expect(new other.TickReleasedError("email")).toBeInstanceOf(
      TickReleasedError,
    );
    expect(new other.LeaseConflictError("exec-id")).toBeInstanceOf(
      LeaseConflictError,
    );
    expect(
      new other.DeferredReadUnavailableError({
        executionId: "exec-id",
        operationId: "op-id",
        attempts: 3,
        lastError: "timeout",
      }),
    ).toBeInstanceOf(DeferredReadUnavailableError);
    expect(new other.ResultNotFoundError("missing")).toBeInstanceOf(
      ResultNotFoundError,
    );
  });
});
