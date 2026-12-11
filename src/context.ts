/**
 * DurableContext - The context object passed to durable execution functions.
 *
 * Provides:
 * - step(name, fn) - Execute a durable step
 * - wait(name, seconds) - Wait for a duration
 * - createCallback(name) - Create a callback and get [promise, url]
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { SchemaLike, SchemaLikeWithJsonSchema } from "./schema";
import type {
  DurableClient,
  CheckpointRequest,
  ErrorMetadata,
  Operation,
  OperationType,
  HeldRunState,
} from "./types";
import { classifyError, heldReasonFor } from "./errorClassification";
import {
  DuplicateNameError,
  DurableValidationError,
  NestedStepError,
  SuspendInsideStepError,
  StepExhaustedError,
  OperationTypeMismatchError,
  ReservedOperationNameError,
  TickReleasedError,
  ResultCorruptError,
  RequestOutcomeUnknownError,
  LeaseConflictError,
  isSdkError,
} from "./errors";
import type { DeterminismGuard } from "./guard";
import { DeterminismViolation } from "./guard";
import type { DormancyTracker } from "./dormancy";
import type { OperationBundleResolver } from "./externalization/resolver";
import {
  isSentinelPrefix,
  type DeferrableField,
} from "./externalization/constants";
import {
  validateMaxAttempts,
  validateWaitSeconds,
  validateCallbackSeconds,
  clampRetryDelayMs,
} from "./limits";
import { getConfig } from "./config";
import {
  serializeError,
  deserializeError,
  guardErrorCause,
} from "./errorCause";
import { TrackedPromise } from "./dormancy";
import {
  deriveOperationId,
  loadOptionalSdkContext,
  type CallerContextApi,
} from "./attribution";

/**
 * Clock interface for time operations.
 * Allows injecting a mock clock for testing.
 */
export interface Clock {
  /** Returns current time in milliseconds since epoch (like Date.now()). */
  now(): number;
}

/** Default clock using global Date. */
export const defaultClock: Clock = {
  now: () => Date.now(),
};

/**
 * Reserved prefix for synthetic DormancyTracker ids the SDK uses to
 * protect in-flight checkpoint HTTP calls from being abandoned by
 * dormancy. User operation names that start with this prefix are
 * rejected at validation time so a user-named operation cannot collide
 * with a synthetic id and cause the synthetic worker's complete() to
 * terminate a real operation's tracker entry.
 */
export const INTERNAL_TRACKER_PREFIX = "__zapier_internal__:";

/** Real-time sleep, used only to absorb a sub-threshold ctx.wait in-process. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Strip $schema URI from JSON Schema - AJV draft-07 doesn't understand draft 2020-12 URIs. */
function stripSchemaUri<T extends object>(schema: T): Omit<T, "$schema"> {
  const copy = { ...schema } as T & { $schema?: string };
  delete copy.$schema;
  return copy as Omit<T, "$schema">;
}

/**
 * Tracks whether execution is inside a step, for enforcing step boundaries.
 * Prevents nested steps and waits/callbacks inside steps.
 */
class StepScope {
  private als = new AsyncLocalStorage<{ name: string }>();

  /** Returns true if currently executing inside a step. */
  isInside(): boolean {
    return this.als.getStore() !== undefined;
  }

  /** Returns the current step name, or null if not inside a step. */
  currentName(): string | null {
    return this.als.getStore()?.name ?? null;
  }

  /** Execute fn inside a step scope. */
  enter<T>(name: string, fn: () => T): T {
    return this.als.run({ name }, fn);
  }
}

export interface DurableContextOptions {
  client: DurableClient;
  tracker: DormancyTracker;
  guard: DeterminismGuard;
  executionId: string;
  leaseToken: string;
  operations: Map<string, Operation>;
  /**
   * Resolver for externalized field bags.
   *
   * `runTick` always constructs one and passes it in. The field is
   * `optional` only to support direct construction of `DurableContext`
   * outside the runner (test fixtures, future embeddings) — no in-tree
   * caller does that today.
   *
   * Behavior when a sentinel-shaped value is read from a completed
   * operation:
   *   - resolver present (production path): fetches the bundle. If the
   *     underlying client lacks `fetchDeferred` and the presigned path
   *     is unavailable, the resolver's `deferredFetcher` wrapper throws
   *     and the tick fails.
   *   - resolver absent (direct-construction only): the sentinel string
   *     flows through verbatim as the step result.
   */
  bundleResolver?: OperationBundleResolver;
  maxAttempts?: number;
  /** Clock for time operations. Defaults to Date.now(). Inject a mock for testing. */
  clock?: Clock;
  /** `execution.wire_version ?? 0`, immutably stamped by the server at the start of the execution. */
  wireVersion?: number;
}

// Type for step options
export interface StepOptions<T> {
  name: string;
  run: () => Promise<T>;
  maxAttempts?: number;
  retryDelaySeconds?: number;
  /** Optional zod schema for the result, from any zod version. Types the result; it is not checked at runtime. */
  outputSchema?: SchemaLike<T>;
}

// Type for wait options
export interface WaitOptions {
  name: string;
  seconds: number;
}

// No deadline: awaiting resolves the bare payload.
export interface CallbackOptions<T = unknown> {
  name: string;
  /** Optional zod schema for the payload, zod 4.2 or later: it is sent to the server as JSON Schema. */
  payloadSchema?: SchemaLikeWithJsonSchema<T>;
}

// Has a deadline: awaiting resolves a CallbackResult<T>.
export interface CallbackOptionsWithTimeout<T = unknown>
  extends CallbackOptions<T> {
  timeoutSeconds: number;
}

export type CallbackResult<T = unknown> =
  | { status: "delivered"; value: T; at: string }
  | { status: "expired"; at: string };

/**
 * A step that failed on this tick but still has attempts left, so the
 * execution suspended to retry rather than exhausting. Recorded on the tick's
 * DurableResult so a host can observe the failure that occurred without
 * waiting for the step to exhaust.
 *
 * This records the failure event, not the retry state: a step that is still
 * in backoff on a later tick (replayed via the time gate without executing)
 * is not recorded again.
 */
export interface RetryingStep {
  /** The step (operation) name that failed. */
  name: string;
  /**
   * The underlying error, already serialized (JSON-safe) by `serializeError`:
   * name, message, stack, own properties, and the recursive `cause`. The same
   * bytes journaled with the failed checkpoint.
   */
  error: unknown;
  /** 1-based attempt number that just failed. */
  attempt: number;
  /** ISO timestamp when the step is next eligible to run. */
  nextRetryAt: string;
}

export class DurableContext {
  private callerContext?: CallerContextApi;

  async prepareCallerContext(): Promise<void> {
    this.callerContext = await loadOptionalSdkContext();
  }

  runWithAttribution<T>(run: () => T, operationName?: string): T {
    const callerContext = this.callerContext;
    if (!callerContext) return run();
    const headers = new Headers(callerContext.getCallerContext().headers);
    headers.delete("zapier-reference-id");
    if (operationName !== undefined) {
      // A new step runs before its first checkpoint, so predict CSR's ID without
      // adding a checkpoint. Prefer stored IDs on retries, including legacy IDs;
      // a changed CSR derivation would make first-attempt attribution disagree.
      headers.set(
        "zapier-reference-id",
        this.operations.get(operationName)?.id ??
          deriveOperationId(this.executionId, operationName),
      );
    }
    // Header defaults merge; reset the bag so a stale reference can be removed
    // without losing unrelated caller headers or context fields.
    return callerContext.runWithCallerContext({ headers: null }, () =>
      callerContext.runWithCallerContext({ headers }, run),
    );
  }

  private client: DurableClient;
  private tracker: DormancyTracker;
  private guard: DeterminismGuard;
  private stepScope = new StepScope();
  private usedNames = new Set<string>();
  private operations: Map<string, Operation>;
  private executionId: string;
  private leaseToken: string;
  private maxAttempts: number;
  private clock: Clock;
  // Execution's stamped wire version (execution.wire_version ?? 0), fixed for
  // the execution's life. Dispatches callback resolution: v0 replays legacy,
  // v1+ resolves a timeoutSeconds callback as a CallbackResult. Under v0 such a
  // callback is typed CallbackResult but resolves the bare payload — the
  // "type-lie" the createCallbackV0 warn flags.
  private wireVersion: number;
  private bundleResolver?: OperationBundleResolver;

  // For resolving callbacks externally (test helper)
  private callbackResolvers = new Map<string, (payload: unknown) => void>();

  // Stores checkpoint errors for runner to check after dormancy
  private checkpointError?: Error;

  // Numbers each checkpoint request's DormancyTracker id.
  private checkpointRequests = 0;

  // Seconds absorbed by in-process waits so far this tick. The context is
  // rebuilt fresh every tick, so this doubles as the per-tick budget counter.
  private inProcessWaitSecondsUsed = 0;

  // Set by the runner immediately before it releases this tick's lease. An
  // in-process sleep still in flight when this flips checks it after waking
  // to skip a completed checkpoint that could only fail against the
  // already-released lease.
  private tickReleased = false;

  // Set when a checkpoint leaves the tick unable to write: its outcome is
  // unknown (the server may have saved it even though no response arrived),
  // or the server rejected it because this tick no longer holds a valid
  // lease. From then on the tick must not write or start anything, even if
  // user code catches the error, so the next tick replays exactly what the
  // server saved. Release accepts an expired lease whose token still
  // matches, so a tick that kept going could otherwise complete or fail the
  // execution without the rejected step.
  private writeError?: RequestOutcomeUnknownError | LeaseConflictError;

  /** The first checkpoint error that ended this tick's writes, if any. */
  getWriteError(): RequestOutcomeUnknownError | LeaseConflictError | undefined {
    return this.writeError;
  }

  // Set when the stored result of a completed step could not be read, for any
  // reason. The runner retries the tick only for a read that may pass. From
  // then on the tick must not write or start anything, even if user code
  // catches the error: code that carried on would start and save steps on a
  // branch the run did not take when the result was readable.
  private readError?: Error;

  /** The first stored-result read that failed this tick, if any. */
  getReadError(): Error | undefined {
    return this.readError;
  }

  /** Returns any checkpoint error that occurred during the tick. */
  getCheckpointError(): Error | undefined {
    return this.checkpointError;
  }

  /** Runner calls this immediately before every client.release call. */
  markReleased(): void {
    this.tickReleased = true;
  }

  // Steps that failed this tick with attempts remaining, so the execution
  // suspended to retry. The runner reads this on the "waiting" return so a
  // suspended tick can report the error that occurred without waiting for
  // exhaustion. Distinct from checkpointError (an SDK-internal checkpoint
  // failure); this is a user step's failure.
  private retryingSteps: RetryingStep[] = [];

  /** Steps that failed this tick with retries remaining (empty if none). */
  getRetryingSteps(): RetryingStep[] {
    return this.retryingSteps;
  }

  // Set when a step's failure on this tick is classified as should be held.
  // Saved in-memory only, so each tick builds a fresh context, and re-derives from
  // the live error every time.
  private pendingHold?: HeldRunState;

  /** Returns held run override for this tick's release, if any step earned one. */
  getPendingHold(): HeldRunState | undefined {
    return this.pendingHold;
  }

  /** Dormancy termination promise — resolves when all work is done and execution is suspended. */
  get termination(): Promise<unknown> {
    return this.tracker.termination;
  }

  /**
   * Creates a TrackedPromise that runs its onAwaited callback in ALLOWED mode.
   *
   * TrackedPromise callbacks execute when user code awaits - which happens in
   * GUARDED context. This helper centralizes the mode switch for SDK internals.
   */
  private guardedPromise<T>(
    inner: Promise<T>,
    onAwaited: () => void,
  ): TrackedPromise<T> {
    return new TrackedPromise(inner, () => this.guardAllowed(onAwaited));
  }

  /** Runs fn in ALLOWED mode (permits non-deterministic APIs). */
  private guardAllowed<T>(fn: () => T): T {
    return this.guard.runAllowed(fn);
  }

  /**
   * Replay a settled callback outcome, ordered by the journaled readyAt.
   */
  private replaySettled<V>(
    name: string,
    readyAt: number,
    value: V,
  ): TrackedPromise<V> {
    let resolve: (v: V) => void;
    const inner = new Promise<V>((r) => {
      resolve = r;
    });
    return this.guardedPromise(inner, () => {
      this.tracker.activateWait(name);
      this.tracker.registerReady(name, readyAt, () => {
        resolve(value);
        this.tracker.complete(name);
      });
    });
  }

  /**
   * Suspend a pending callback. The stored resolver fires only via the
   * resolveCallback test helper — production deliveries replay from the
   * journal.
   */
  private suspendPending<V>(
    name: string,
    toValue: (payload: unknown) => V,
  ): TrackedPromise<V> {
    let resolve: (v: V) => void;
    const inner = new Promise<V>((r) => {
      resolve = r;
    });
    this.callbackResolvers.set(name, (payload: unknown) => {
      resolve(toValue(payload));
    });
    return this.guardedPromise(inner, () => this.tracker.activateWait(name));
  }

  /** Returns a promise that never resolves - signals suspension to the runtime. */
  private suspend(): Promise<never> {
    return new Promise(() => {});
  }

  /**
   * Checkpoints an operation and updates local cache with server response.
   *
   * The request counts as ACTIVE work until it settles, so dormancy cannot
   * release the tick while a write is in flight. Without this, a parallel
   * branch that is already WAITING or PAUSED lets the tick release under a
   * createCallback checkpoint. The callback then resolves after the release,
   * and user code runs its next step against a released lease.
   */
  private async checkpoint(
    operation: CheckpointRequest["operation"],
  ): Promise<Operation> {
    if (this.writeError) throw this.writeError;
    if (this.readError) throw this.readError;
    const workId = `${INTERNAL_TRACKER_PREFIX}checkpoint-request:${++this.checkpointRequests}`;
    this.tracker.beginWork(workId);
    let response;
    try {
      response = await this.client.checkpoint(this.executionId, {
        lease_token: this.leaseToken,
        operation,
      });
    } catch (error) {
      if (
        error instanceof RequestOutcomeUnknownError ||
        error instanceof LeaseConflictError
      ) {
        this.writeError ??= error;
      }
      throw error;
    } finally {
      this.tracker.complete(workId);
    }
    if (
      this.callerContext &&
      operation.type === "step" &&
      !this.operations.has(operation.name)
    ) {
      const predicted = deriveOperationId(this.executionId, operation.name);
      if (predicted !== response.operation.id) {
        // Requests already ran with the prediction; retain the authoritative ID.
        console.warn(
          `[zapier-durable] execution ${this.executionId}: step ` +
            `"${operation.name}" sent zapier-reference-id ${predicted}, but the ` +
            `server stored ${response.operation.id}`,
        );
      }
    }
    // Sync local cache with server-generated fields
    this.operations.set(response.operation.name, response.operation);
    return response.operation;
  }

  /** Constructs callback URL from token using client's base URL. */
  private callbackUrl(token: string): string {
    return `${this.client.callbackBaseUrl}/${token}`;
  }

  /**
   * Validates operation invariants and returns existing operation if any.
   *
   * Checks:
   * - Name uniqueness (throws DuplicateNameError)
   * - Not inside a step (throws NestedStepError or SuspendInsideStepError)
   * - Type consistency with existing operation (throws OperationTypeMismatchError)
   */
  private validateOperation(
    name: string,
    type: OperationType,
  ): Operation | undefined {
    // Nothing new starts once the tick can no longer write.
    if (this.writeError) throw this.writeError;
    // Nothing new starts once a stored result could not be read.
    if (this.readError) throw this.readError;
    // Nothing new starts once the tick has released: it could not be saved.
    if (this.tickReleased) throw new TickReleasedError(name);
    // UUIDv5 encodes names as UTF-8; reject lone surrogates before user effects.
    if (/[\uD800-\uDFFF]/u.test(name)) {
      throw new DurableValidationError(
        name,
        `Operation name must be well-formed Unicode: ${JSON.stringify(name)}`,
      );
    }
    if (name.startsWith(INTERNAL_TRACKER_PREFIX)) {
      throw new ReservedOperationNameError(name, INTERNAL_TRACKER_PREFIX);
    }
    if (this.usedNames.has(name)) {
      throw new DuplicateNameError(name);
    }
    this.usedNames.add(name);

    if (this.stepScope.isInside()) {
      throw type === "step"
        ? new NestedStepError(name, this.stepScope.currentName())
        : new SuspendInsideStepError(type, name, this.stepScope.currentName());
    }

    const existing = this.operations.get(name);
    if (existing && existing.type !== type) {
      throw new OperationTypeMismatchError(name, type, existing.type);
    }

    return existing;
  }

  constructor(options: DurableContextOptions) {
    this.client = options.client;
    this.tracker = options.tracker;
    this.guard = options.guard;
    this.executionId = options.executionId;
    this.leaseToken = options.leaseToken;
    this.operations = options.operations;
    this.bundleResolver = options.bundleResolver;
    this.maxAttempts = validateMaxAttempts(options.maxAttempts);
    this.clock = options.clock ?? defaultClock;
    this.wireVersion = options.wireVersion ?? 0;
  }

  /**
   * Returns the materialized value of a deferrable field on a completed
   * operation, handling the externalized-bundle case transparently. If the
   * inline value is a sentinel string, the bundle is fetched (or read from
   * cache) via the resolver and the requested field is read from it.
   * Without a resolver (e.g. memory client), sentinels pass through as
   * raw strings — those clients don't produce sentinels anyway.
   *
   * `field` is typed against `DEFERRABLE_FIELDS`, so adding a new field to
   * the externalization contract requires updating the constants module —
   * the call sites won't compile against a stale list.
   */
  private async readDeferredField<T>(
    existing: Operation,
    field: DeferrableField,
  ): Promise<T> {
    const inline = (existing as unknown as Record<string, unknown>)[field];
    if (this.bundleResolver && isSentinelPrefix(inline)) {
      // Register the S3/fetchDeferred round-trip as ACTIVE work so dormancy
      // cannot terminate the tick while hydration is in flight. Without this,
      // a completed externalized step replayed alongside a live blocker (e.g.
      // inside Promise.all) is invisible to shouldTerminate() (no ACTIVE op),
      // so the settle loop suspends the tick mid-fetch, abandons this promise,
      // and strands the run. Mirrors the checkpoint guard below.
      const hydrateWorkId = `${INTERNAL_TRACKER_PREFIX}hydrate:${existing.name}`;
      this.tracker.beginWork(hydrateWorkId);
      try {
        const bag = await this.bundleResolver.resolve(existing);
        if (!(field in bag)) {
          throw new ResultCorruptError(
            `Bundle for operation ${existing.id} missing expected field "${field}"`,
            {
              kind: "decompress_error",
              executionId: this.executionId,
              operationId: existing.id,
            },
          );
        }
        return bag[field] as T;
      } catch (error) {
        this.readError ??=
          error instanceof Error ? error : new Error(String(error));
        throw error;
      } finally {
        this.tracker.complete(hydrateWorkId);
      }
    }
    return inline as T;
  }

  // Overloaded step signatures
  step<T>(name: string, fn: () => Promise<T>): Promise<T>;
  step<T>(options: StepOptions<T>): Promise<T>;
  async step<T>(
    nameOrOptions: string | StepOptions<T>,
    fn?: () => Promise<T>,
  ): Promise<T> {
    const name =
      typeof nameOrOptions === "string" ? nameOrOptions : nameOrOptions.name;
    const run = typeof nameOrOptions === "string" ? fn! : nameOrOptions.run;
    const maxAttempts =
      typeof nameOrOptions === "string"
        ? this.maxAttempts
        : validateMaxAttempts(nameOrOptions.maxAttempts ?? this.maxAttempts);
    const retryDelaySeconds =
      typeof nameOrOptions === "string"
        ? 5
        : (nameOrOptions.retryDelaySeconds ?? 5);
    const existing = this.validateOperation(name, "step");

    if (existing?.status === "completed") {
      // SDK-internal transport (fetch / crypto.subtle) — run in ALLOWED so
      // the determinism guard's globals patch doesn't trip user code that
      // happens to be awaiting a sentinel-bearing step replay.
      return this.guardAllowed(() =>
        this.readDeferredField<T>(existing, "result"),
      );
    }
    if (existing?.status === "exhausted") {
      throw new StepExhaustedError(
        name,
        guardErrorCause(deserializeError(existing.error), this.guard),
      );
    }

    // Entire step body in ALLOWED - SDK internals + user fn
    return this.stepScope.enter(name, () => {
      return this.guardAllowed(async () => {
        // Time gating: if retry not due yet, suspend without executing
        // Uses operation's next_retry_at from server, compared against current time
        if (existing?.status === "failed" && existing.next_retry_at) {
          const nextRetry = new Date(existing.next_retry_at).getTime();
          if (nextRetry > this.clock.now()) {
            this.tracker.beginWork(name);
            this.tracker.pause(name);
            return this.suspend();
          }
        }

        this.tracker.beginWork(name);

        try {
          const result = await this.runWithAttribution(run, name);
          await this.checkpoint({
            name,
            type: "step",
            status: "completed",
            result,
          });
          this.tracker.complete(name);
          return result;
        } catch (error) {
          if (isSdkError(error) || error instanceof DeterminismViolation) {
            this.tracker.complete(name);
            throw error;
          }

          // Serialize once: the journaled bytes are both what we checkpoint
          // and what the live-exhaustion cause is rehydrated from, so the
          // cause a workflow catches on this tick is identical to the one it
          // catches on every replay tick.
          const serializedError = serializeError(error);
          const classification = classifyError({ error });
          const errorMetadata: ErrorMetadata = { cause: classification.cause };
          if (classification.statusCode !== undefined) {
            errorMetadata.statusCode = classification.statusCode;
          }
          const attempt = (existing?.retry_count ?? 0) + 1;
          // SDK is authoritative on exhaustion; server uses max_attempts only
          // for wake scheduling (retry_count < max_attempts).

          // Wrap the failure/exhausted checkpoint in a synthetic ACTIVE
          // worker so dormancy cannot fire while the checkpoint is in
          // flight. Without this guard, pause(name) below would transition
          // the step to PAUSED before the HTTP call completes; the runner
          // would then race ahead, call release(), null the lease, and the
          // checkpoint would land as 409 "Lease invalid or expired" with the
          // operation never recorded.
          //
          // The id uses INTERNAL_TRACKER_PREFIX so it cannot collide with
          // a user-named operation -- validateOperation rejects any user
          // name that starts with that prefix.
          const checkpointWorkId = `${INTERNAL_TRACKER_PREFIX}checkpoint:${name}`;

          if (attempt < maxAttempts) {
            const baseMs = retryDelaySeconds * 1000;
            const backoffMs = clampRetryDelayMs(
              baseMs * Math.pow(2, attempt - 1),
            );
            // Compute next_retry_at client-side (SDK owns retry policy)
            const nextRetryAt = new Date(
              this.clock.now() + backoffMs,
            ).toISOString();
            this.tracker.beginWork(checkpointWorkId);
            try {
              await this.checkpoint({
                name,
                type: "step",
                status: "failed",
                error: serializedError,
                error_metadata: errorMetadata,
                retry_count: attempt,
                max_attempts: maxAttempts,
                next_retry_at: nextRetryAt,
              });
            } catch (checkpointError) {
              // The step is over even though its failure was not saved. Left
              // ACTIVE, it would keep the tick from ever going dormant.
              this.tracker.complete(name);
              throw checkpointError;
            } finally {
              this.tracker.complete(checkpointWorkId);
            }
            this.tracker.pause(name);
            // Record the failure so the runner can report it on this tick's
            // "waiting" return. serializedError is the same JSON-safe chain
            // journaled above.
            this.retryingSteps.push({
              name,
              error: serializedError,
              attempt,
              nextRetryAt,
            });
            // The `!this.pendingHold` check is for cases like
            // `Promise.all()` where multiple steps are in the `held` condition
            // The first one to resolve with a hold will populate the held reason.
            const heldReason = heldReasonFor(classification.cause);
            if (heldReason && !this.pendingHold) {
              this.pendingHold = {
                status: "held",
                reason: heldReason,
                ...(classification.detail !== undefined
                  ? { detail: classification.detail }
                  : {}),
              };
            }
            return this.suspend();
          } else {
            this.tracker.beginWork(checkpointWorkId);
            try {
              await this.checkpoint({
                name,
                type: "step",
                status: "exhausted",
                error: serializedError,
                error_metadata: errorMetadata,
                retry_count: attempt,
                max_attempts: maxAttempts,
              });
            } catch (checkpointError) {
              this.tracker.complete(name);
              throw checkpointError;
            } finally {
              this.tracker.complete(checkpointWorkId);
            }
            this.tracker.complete(name);
            throw new StepExhaustedError(
              name,
              guardErrorCause(deserializeError(serializedError), this.guard),
            );
          }
        }
      });
    });
  }

  /**
   * Await-time absorption decision: eligible waits sleep out the remainder
   * in-process and checkpoint completed; ineligible ones just activateWait
   * and suspend as today. Shared by a wait's first tick (pendingSucceeded
   * settles its call-time pending checkpoint) and a replay that finds it
   * already pending (pendingSucceeded is a resolved-true promise; the
   * journaled resume_at is already in this.operations from checkout).
   *
   * The decision and the sleep both derive from the server-stamped
   * resume_at -- never a local clock snapshot taken before the checkpoint
   * response lands.
   */
  private async absorbWaitAtAwait(
    name: string,
    pendingSucceeded: Promise<boolean>,
    resolve: () => void,
  ): Promise<void> {
    this.tracker.activateWait(name);

    // The wait is now a WAITING blocker, not ACTIVE work, so it alone
    // wouldn't stop dormancy from firing while we're still awaiting the
    // pending checkpoint's response. Cover that gap with our own ACTIVE
    // work rather than relying on the call site's checkpointWorkId, whose
    // `finally` may already have completed by the time we get here.
    const pendingWaitWorkId = `${INTERNAL_TRACKER_PREFIX}wait-pending:${name}`;
    this.tracker.beginWork(pendingWaitWorkId);
    let ok: boolean;
    try {
      ok = await pendingSucceeded;
    } finally {
      this.tracker.complete(pendingWaitWorkId);
    }
    // Checkpoint failed (checkpointError is already stored for the runner
    // to surface): suspend as a normal blocker. No absorption, no budget
    // charge -- the sticky checkpointError makes this tick's eventual
    // release report failed, same as any other checkpoint failure.
    if (!ok) return;

    // Authoritative: the pending checkpoint landed, so this.operations
    // carries the server-stamped resume_at.
    const resumeAtIso = this.operations.get(name)!.resume_at!;
    const resumeAtMs = new Date(resumeAtIso).getTime();
    const remainingSeconds = Math.max(0, resumeAtMs - this.clock.now()) / 1000;

    const config = getConfig();
    const eligible =
      config.waitInProcessThresholdSeconds > 0 &&
      remainingSeconds <= config.waitInProcessThresholdSeconds &&
      this.inProcessWaitSecondsUsed + remainingSeconds <=
        config.waitInProcessBudgetSeconds;
    if (!eligible) return;

    this.inProcessWaitSecondsUsed += remainingSeconds;
    const sleepWorkId = `${INTERNAL_TRACKER_PREFIX}inprocess-sleep:${name}`;
    this.tracker.beginWork(sleepWorkId);

    await sleep(remainingSeconds * 1000);

    if (this.tickReleased) {
      // The tick released mid-sleep; the pending row already covers the
      // wait, so a post-release checkpoint could only fail against the
      // released lease. This branch skips registerReady below, so it must
      // complete the wait's own tracker id itself.
      this.tracker.complete(sleepWorkId);
      this.tracker.complete(name);
      resolve();
      return;
    }

    try {
      await this.checkpoint({
        name,
        type: "wait",
        status: "completed",
        resume_at: resumeAtIso,
      });
    } catch {
      // A completed checkpoint that fails after a successful pending
      // checkpoint does not poison the run: the pending row already covers
      // durability, and replay resolves this wait on the same branch below.
    }

    this.tracker.complete(sleepWorkId);
    this.tracker.registerReady(name, resumeAtMs, () => {
      resolve();
      this.tracker.complete(name);
    });
  }

  // Overloaded wait signatures
  wait(name: string, seconds: number): TrackedPromise<void>;
  wait(options: WaitOptions): TrackedPromise<void>;
  wait(
    nameOrOptions: string | WaitOptions,
    secondsArg?: number,
  ): TrackedPromise<void> {
    const name =
      typeof nameOrOptions === "string" ? nameOrOptions : nameOrOptions.name;
    const seconds = validateWaitSeconds(
      typeof nameOrOptions === "string" ? secondsArg! : nameOrOptions.seconds,
    );
    const existing = this.validateOperation(name, "wait");

    // Entire wait body in ALLOWED (no user code here, just SDK internals)
    return this.guardAllowed(() => {
      // Completed wait (either from replay or server-side auto-completion at
      // checkout) — register with ready queue.
      if (existing?.status === "completed") {
        this.tracker.registerWait(name);

        let resolve: () => void;
        const inner = new Promise<void>((r) => {
          resolve = r;
        });

        // Use resume_at if available, otherwise use created_at as fallback
        const readyAt = existing.resume_at
          ? new Date(existing.resume_at).getTime()
          : new Date(existing.created_at).getTime();

        return this.guardedPromise(inner, () => {
          this.tracker.activateWait(name);
          // Register with ready queue for proper ordering
          this.tracker.registerReady(name, readyAt, () => {
            resolve();
            this.tracker.complete(name);
          });
        });
      }

      // First time or pending: register, and on first encounter always
      // checkpoint pending (the in-process threshold/budget decision moves
      // entirely to await time, in absorbWaitAtAwait). Until awaited this
      // is indistinguishable from an above-threshold wait: an unawaited
      // wait is a journaled pending row and nothing more, and no timer
      // exists before the first await, matching the suspend path.
      let resolve: () => void;
      const inner = new Promise<void>((r) => {
        resolve = r;
      });

      if (!existing) {
        this.tracker.registerWait(name);

        // See INTERNAL_TRACKER_PREFIX docs: this id cannot collide with a
        // user-named operation because validateOperation rejects names with
        // the reserved prefix.
        const checkpointWorkId = `${INTERNAL_TRACKER_PREFIX}checkpoint:${name}`;
        this.tracker.beginWork(checkpointWorkId);
        // Send the duration; the server stamps resume_at from its own clock.
        // pendingSucceeded conveys success: true once the response landed
        // and this.operations carries the server-stamped resume_at, false
        // on failure (the error is still stored to checkpointError below).
        const pendingSucceeded: Promise<boolean> = this.checkpoint({
          name,
          type: "wait",
          status: "pending",
          duration_seconds: seconds,
        })
          .then(() => true)
          .catch((error) => {
            this.checkpointError = error; // Store for runner to check after dormancy
            return false;
          })
          .finally(() => {
            this.tracker.complete(checkpointWorkId); // Always complete - enables dormancy
          });

        return this.guardedPromise(inner, () =>
          this.absorbWaitAtAwait(name, pendingSucceeded, resolve),
        );
      }

      // Replay: journal already has this wait pending from an earlier tick,
      // with its server-stamped resume_at already in this.operations from
      // checkout. Same await-time decision as first encounter; no checkpoint
      // to send here since a previous tick already did.
      this.tracker.registerWait(name);

      return this.guardedPromise(inner, () =>
        this.absorbWaitAtAwait(name, Promise.resolve(true), resolve),
      );
    });
  }

  // Overloaded createCallback signatures
  createCallback(name: string): Promise<[TrackedPromise<unknown>, string]>;
  createCallback<T>(
    options: CallbackOptionsWithTimeout<T>,
  ): Promise<[TrackedPromise<CallbackResult<T>>, string]>;
  createCallback<T>(
    options: CallbackOptions<T>,
  ): Promise<[TrackedPromise<T>, string]>;
  async createCallback<T = unknown>(
    nameOrOptions: string | CallbackOptions<T> | CallbackOptionsWithTimeout<T>,
  ): Promise<[TrackedPromise<T> | TrackedPromise<CallbackResult<T>>, string]> {
    const name =
      typeof nameOrOptions === "string" ? nameOrOptions : nameOrOptions.name;
    const timeoutSeconds =
      typeof nameOrOptions !== "string" && "timeoutSeconds" in nameOrOptions
        ? nameOrOptions.timeoutSeconds
        : undefined;
    const payloadSchema =
      typeof nameOrOptions === "string"
        ? undefined
        : nameOrOptions.payloadSchema;
    const op = this.validateOperation(name, "callback");

    if (this.wireVersion >= 1) {
      return this.createCallbackV1<T>({
        name,
        timeoutSeconds,
        payloadSchema,
        op,
      });
    }
    return this.createCallbackV0<T>({
      name,
      timeoutSeconds,
      payloadSchema,
      op,
    });
  }

  /**
   * The wire v0 callback path. v0 has no server-side expiry, so a callback
   * here can only ever be delivered: with timeoutSeconds it resolves a
   * delivered CallbackResult (never an expired one) to honour the overload's
   * type; without it, the bare payload, byte-identical to legacy.
   */
  private async createCallbackV0<T>({
    name,
    timeoutSeconds,
    payloadSchema,
    op: existing,
  }: {
    name: string;
    timeoutSeconds: number | undefined;
    payloadSchema: SchemaLikeWithJsonSchema<T> | undefined;
    op: Operation | undefined;
  }): Promise<[TrackedPromise<T> | TrackedPromise<CallbackResult<T>>, string]> {
    let op = existing;
    const hasDeadline = timeoutSeconds !== undefined;

    // Entire createCallback body in ALLOWED (no user code here, just SDK internals)
    return this.guardAllowed(async () => {
      // First time: checkpoint (server generates token, updates local cache)
      if (!op) {
        if (timeoutSeconds !== undefined) {
          // v0 honours the CallbackResult shape but has no server expiry, so
          // the callback can only ever resolve { status: "delivered" }. We
          // accept it (in-flight v0 executions pass timeoutSeconds); warn once
          // that the deadline isn't enforced until the account is on v1.
          console.warn(
            `[zapier-durable] execution ${this.executionId}: callback ` +
              `"${name}" was created with timeoutSeconds, but this execution ` +
              `replays under wire v0 — it resolves a delivered CallbackResult ` +
              `and never expires. The deadline is not enforced until the ` +
              `account is on durable_wire_version v1.`,
          );
        }
        const expiresMs = validateCallbackSeconds(timeoutSeconds) * 1000;
        this.tracker.registerWait(name);
        // Compute expires_at client-side (SDK owns timeout duration)
        op = await this.checkpoint({
          name,
          type: "callback",
          status: "pending",
          expires_at: new Date(this.clock.now() + expiresMs).toISOString(),
          payload_schema: payloadSchema
            ? stripSchemaUri(payloadSchema.toJSONSchema())
            : undefined,
        });
      }

      // op now has server-generated callback_token
      if (!op.callback_token) {
        throw new Error(
          `Callback "${name}" missing callback_token - data corruption`,
        );
      }
      const url = this.callbackUrl(op.callback_token);

      // An expired row can't exist in a legitimate v0 journal (the
      // timeout_seconds column only rides the wire on v1). Fail loudly rather than fall
      // through to suspend and hang forever.
      if (op.status === "expired") {
        throw new Error(
          `Callback "${name}" is expired in the journal but this execution ` +
            `replays under wire v0, which cannot produce expired ` +
            `callbacks. The journal and the execution's wire version ` +
            `disagree - data corruption.`,
        );
      }

      // Completed: replay the delivered outcome, ordered by completed_at.
      if (op.status === "completed") {
        this.tracker.registerWait(name);
        const readyAt = new Date(op.completed_at ?? op.created_at).getTime();

        if (hasDeadline) {
          // v0 has no server expiry, so a settled callback is always delivered.
          const outcome: CallbackResult<T> = {
            status: "delivered",
            value: op.payload as T,
            at: op.completed_at ?? op.created_at,
          };
          return [this.replaySettled(name, readyAt, outcome), url];
        }
        return [this.replaySettled<T>(name, readyAt, op.payload as T), url];
      }

      // Pending: suspend until delivery (v0 never expires).
      this.tracker.registerWait(name);

      if (hasDeadline) {
        const tracked = this.suspendPending<CallbackResult<T>>(
          name,
          (payload) => ({
            status: "delivered",
            value: payload as T,
            at: new Date(this.clock.now()).toISOString(),
          }),
        );
        return [tracked, url];
      }
      return [this.suspendPending<T>(name, (payload) => payload as T), url];
    });
  }

  /**
   * Wire v1 callback path. The deadline rides the wire as timeout_seconds
   * for the server to stamp from its own clock. A call site that passed
   * timeoutSeconds awaits a CallbackResult; one that didn't resolves the
   * bare payload and cannot expire.
   */
  private async createCallbackV1<T>({
    name,
    timeoutSeconds,
    payloadSchema,
    op: existing,
  }: {
    name: string;
    timeoutSeconds: number | undefined;
    payloadSchema: SchemaLikeWithJsonSchema<T> | undefined;
    op: Operation | undefined;
  }): Promise<[TrackedPromise<T> | TrackedPromise<CallbackResult<T>>, string]> {
    let op = existing;
    const hasDeadline = timeoutSeconds !== undefined;

    // Entire createCallback body in ALLOWED (no user code here, just SDK internals)
    return this.guardAllowed(async () => {
      // Server generates the callback_token and updates the local cache.
      if (!op) {
        const checkpointTimeout = hasDeadline
          ? validateCallbackSeconds(timeoutSeconds)
          : undefined;
        this.tracker.registerWait(name);
        op = await this.checkpoint({
          name,
          type: "callback",
          status: "pending",
          timeout_seconds: checkpointTimeout,
          payload_schema: payloadSchema
            ? stripSchemaUri(payloadSchema.toJSONSchema())
            : undefined,
        });
      } else {
        // Journal wins on values; a mismatch means the durable code changed
        // between ticks. An absent key (vs explicit null = no-timeout) means the
        // server didn't echo the column — no opinion, no warning.
        const journaled = op.timeout_seconds;
        if (journaled !== undefined && journaled !== (timeoutSeconds ?? null)) {
          console.warn(
            `[zapier-durable] execution ${this.executionId}: ` +
              `Callback "${name}": code requests ` +
              `timeoutSeconds=${timeoutSeconds ?? "none"} but the journal ` +
              `recorded timeout_seconds=${journaled ?? "none"}. ` +
              `The journaled deadline wins.`,
          );
        }
      }
      const journaledOp = op;

      // Replay shape is journal-derived: an existing row's wrapper-ness is
      // fixed by its journaled timeout_seconds, so changing the code's
      // timeoutSeconds between ticks can't flip a settled callback's shape.
      // An un-echoed column (undefined) means no opinion — use the call site.
      const wrap =
        journaledOp.timeout_seconds === undefined
          ? hasDeadline
          : journaledOp.timeout_seconds !== null;

      if (!journaledOp.callback_token) {
        throw new Error(
          `Callback "${name}" missing callback_token - data corruption`,
        );
      }
      const url = this.callbackUrl(journaledOp.callback_token);

      // Settled (completed or expired): replay the journaled outcome.
      if (
        journaledOp.status === "completed" ||
        journaledOp.status === "expired"
      ) {
        this.tracker.registerWait(name);

        // Sort by when the outcome happened: delivery at completed_at,
        // expiry at expires_at; created_at as fallback for legacy rows.
        const readyAt = new Date(
          (journaledOp.status === "completed"
            ? journaledOp.completed_at
            : journaledOp.expires_at) ?? journaledOp.created_at,
        ).getTime();

        if (wrap) {
          // Build the wrapper from journaled fields. Key on status, not
          // field presence — a delivered JSON null payload is legal.
          const outcome: CallbackResult<T> =
            journaledOp.status === "completed"
              ? {
                  status: "delivered",
                  value: journaledOp.payload as T,
                  at: journaledOp.completed_at ?? journaledOp.created_at,
                }
              : {
                  status: "expired",
                  at: journaledOp.expires_at ?? journaledOp.created_at,
                };

          return [this.replaySettled(name, readyAt, outcome), url];
        }

        if (journaledOp.status === "expired") {
          // Reached only when the journal didn't echo timeout_seconds (so
          // `wrap` fell back to the call site) and the code now passes none:
          // an expired callback has no payload to resolve. Fail loudly.
          throw new Error(
            `Callback "${name}" expired in the journal but neither the ` +
              `journal nor the current code carries a timeoutSeconds; an ` +
              `expired callback has no payload to resolve.`,
          );
        }

        return [
          this.replaySettled<T>(name, readyAt, journaledOp.payload as T),
          url,
        ];
      }

      this.tracker.registerWait(name);

      if (wrap) {
        // The test-helper resolver can only mean a delivery, so a
        // clock-stamped `at` is acceptable here (see suspendPending).
        const tracked = this.suspendPending<CallbackResult<T>>(
          name,
          (payload) => ({
            status: "delivered",
            value: payload as T,
            at: new Date(this.clock.now()).toISOString(),
          }),
        );
        return [tracked, url];
      }

      return [this.suspendPending<T>(name, (payload) => payload as T), url];
    });
  }

  // Test helper: deliver a callback payload in-process. The stored resolver
  // wraps it to match what the call site awaits (bare payload or
  // CallbackResult).
  resolveCallback(name: string, payload: unknown): void {
    this.guardAllowed(() => {
      const resolver = this.callbackResolvers.get(name);
      if (resolver) {
        resolver(payload);
        this.tracker.complete(name);
      }
    });
  }
}
