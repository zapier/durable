/**
 * @zapier/zapier-durable/runner
 *
 * Server-only subpath: tick execution lifecycle, DurableContext class,
 * determinism guard, dormancy tracking.
 *
 * This subpath contains everything needed to RUN a durable tick locally.
 * It requires Node.js (uses node:async_hooks, patches globals, etc.).
 */

// Tick execution
export { runTick, executeTick } from "../runner";
export type {
  RunTickOptions,
  ExecuteTickOptions,
  DurableResult,
} from "../runner";

// Context class (the Node implementation — uses AsyncLocalStorage)
export { DurableContext, defaultClock } from "../context";
export type {
  DurableContextOptions,
  StepOptions,
  WaitOptions,
  CallbackOptions,
  CallbackOptionsWithTimeout,
  CallbackResult,
  Clock,
} from "../context";

// Wire versioning (callback-resolution dispatch)
export { SDK_WIRE_VERSION_MAX, WIRE_VERSION_HEADER } from "../wire-version";

// Dormancy tracking (microtask-level event loop introspection)
export { DormancyTracker, TrackedPromise } from "../dormancy";
export type { TerminationResult } from "../dormancy";

// Determinism guard (patches globals: Math.random, Date.now, setTimeout, etc.)
export {
  DeterminismGuard,
  DeterminismViolation,
  guardedImportsPlugin,
  generateShimSource,
  generatePreloadSource,
} from "../guard";
export type { GlobalGuardConfig, ModuleShimConfig } from "../guard";

// Runner-specific errors
export {
  DuplicateNameError,
  NestedStepError,
  SuspendInsideStepError,
  StepExhaustedError,
  LeaseConflictError,
  RequestOutcomeUnknownError,
  DeferredReadUnavailableError,
  TickReleasedError,
  OperationTypeMismatchError,
  ResultTooLargeError,
  ResultNotFoundError,
  ResultCorruptError,
  ReservedOperationNameError,
  WireVersionMismatchError,
  CallbackGoneError,
  CallbackExpiredError,
  CallbackCancelledError,
  CallbackConflictError,
  isSdkError,
} from "../errors";
