/**
 * @zapier/zapier-durable
 *
 * Root barrel — re-exports everything for convenience. Targeted subpaths
 * are also available:
 *   @zapier/zapier-durable/runner  — server-only tick execution
 *   @zapier/zapier-durable/node    — Node config, filesystem adapter
 *   @zapier/zapier-durable/testing — MemoryClient
 */

// ─── Definition ──────────────────────────────────────────────────────────────

export { defineDurable } from "./define";
export type {
  DefineDurableOptions,
  CallableDurable,
  DurableCallOptions,
  DurableDefinition,
  DurableResult,
} from "./define";
export type { SchemaLike, SchemaLikeWithJsonSchema } from "./schema";

// ─── Context ─────────────────────────────────────────────────────────────────

export { DurableContext, defaultClock } from "./context";
export type {
  StepOptions,
  WaitOptions,
  CallbackOptions,
  CallbackOptionsWithTimeout,
  CallbackResult,
  Clock,
} from "./context";

// ─── Wire versioning ───────────────────────────────────────────────────────

export { SDK_WIRE_VERSION_MAX, WIRE_VERSION_HEADER } from "./wire-version";

// ─── Runner ──────────────────────────────────────────────────────────────────

export { runTick, executeTick } from "./runner";
export type { RunTickOptions, ExecuteTickOptions } from "./runner";

// ─── Configuration ───────────────────────────────────────────────────────────

export {
  getConfig,
  configureDurable,
  resetConfig,
  createClient,
} from "./config";
export type { DurableConfig, AdapterType } from "./config";

// ─── Protocol types ──────────────────────────────────────────────────────────

export type {
  DurableClient,
  DueExecutionSource,
  Execution,
  Operation,
  ExecutionStatus,
  OperationType,
  OperationStatus,
  CheckpointOperationStatus,
  CreateExecutionRequest,
  CreateExecutionResponse,
  ClaimDueOptions,
  ClaimedExecution,
  ClaimDueResult,
  CheckoutRequest,
  CheckoutResponse,
  CheckpointRequest,
  CheckpointResponse,
  ErrorMetadata,
  HeldReason,
  RunStateDirective,
  ReleaseRequest,
  ReleaseResponse,
  CallbackRequest,
  CallbackResponse,
  PresignedBlock,
  DeferredFieldsResponse,
} from "./types";

// ─── Errors ──────────────────────────────────────────────────────────────────

export {
  DuplicateNameError,
  NestedStepError,
  SuspendInsideStepError,
  StepExhaustedError,
  LeaseConflictError,
  RequestOutcomeUnknownError,
  DeferredReadUnavailableError,
  OperationTypeMismatchError,
  ResultTooLargeError,
  ResultNotFoundError,
  ResultCorruptError,
  ReservedOperationNameError,
  TickReleasedError,
  WireVersionMismatchError,
  CallbackGoneError,
  CallbackExpiredError,
  CallbackCancelledError,
  CallbackConflictError,
  ExecutionTerminalError,
  IdempotencyConflictError,
  isSdkError,
} from "./errors";

// ─── Determinism guard ───────────────────────────────────────────────────────

export {
  DeterminismGuard,
  DeterminismViolation,
  guardedImportsPlugin,
  generateShimSource,
  generatePreloadSource,
} from "./guard";
export type { GlobalGuardConfig, ModuleShimConfig } from "./guard";

// ─── Dormancy ────────────────────────────────────────────────────────────────

export { DormancyTracker, TrackedPromise } from "./dormancy";
export type { TerminationResult } from "./dormancy";

// ─── Clients ─────────────────────────────────────────────────────────────────

export { MemoryClient, FilesystemClient, RestClient } from "./clients";
export type { FilesystemClientOptions, RestClientOptions } from "./clients";

// ─── Limits ──────────────────────────────────────────────────────────────────

export {
  DURATION_LIMITS,
  RETRY_LIMITS,
  WAIT_LIMITS,
  CALLBACK_LIMITS,
  RETRY_DELAY_LIMITS,
} from "./limits";
