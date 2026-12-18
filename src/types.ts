/**
 * Type definitions for the Durable Execution system.
 */

// === Enums ===

export type ExecutionStatus = "running" | "waiting" | "completed" | "failed";
export type OperationType = "step" | "wait" | "callback";
export type OperationStatus =
  | "pending"
  | "completed"
  | "failed"
  | "exhausted"
  | "expired";

/**
 * Statuses a client may write on a checkpoint — excludes "expired" so a
 * forged expiry can't type-check onto the wire (the server also 422s it).
 */
export type CheckpointOperationStatus = Exclude<OperationStatus, "expired">;
export type ResumeUrlDeliveryState =
  | "awaiting_delivery"
  | "delivered"
  | "delivery_failed"
  | "attempted_redelivery";

/**
 * NOTE: Must match the code-substrate-runner `HELD_REASONS`, otherwise will
 * be categorized as "unknown".
 */
export type HeldReason =
  | "stale_authentication"
  | "authentication_revoked"
  | "over_task_limit"
  | "app_restriction"
  | "banned_app_action";

export interface ErrorMetadata {
  cause: string;
  statusCode?: number;
}

interface RunStateBase {
  status: string;
  reason: string;
  detail?: string;
}

export interface HeldRunState extends RunStateBase {
  status: "held";
  reason: HeldReason;
  detail?: string;
}

// Can be extended in the future with other run states, e.g. `WaitingRunState`, etc.
export type RunStateDirective = HeldRunState;

// === Entities ===

export interface Execution {
  id: string; // UUIDv7, server-generated
  name: string;
  status: ExecutionStatus;
  input: unknown;
  output?: unknown;
  error?: unknown;
  metadata?: Record<string, unknown>;

  // Tracing
  correlation_id?: string;
  causation_id?: string;

  // Ownership
  account_id?: string;
  custom_user_id?: string;

  // Lease
  lease_token?: string;
  lease_expires_at?: string; // ISO timestamp

  // Wake scheduling
  wake_at?: string | null;

  // Push mode
  resume_url?: string;
  last_wake_sent?: string;

  // Push mode delivery state
  resume_url_delivery_state?: ResumeUrlDeliveryState;

  /** Wire version, immutably stamped by the server at the start of an execution. */
  wire_version?: number;

  created_at: string;
}

export interface Operation {
  id: string; // UUIDv7, server-generated
  execution_id: string;
  name: string;
  type: OperationType;
  status: OperationStatus;

  // Step fields
  result?: unknown;
  error?: unknown;
  retry_count: number;
  max_attempts?: number;
  next_retry_at?: string;

  // Wait fields
  resume_at?: string; // renamed from wait_until

  // Callback fields
  callback_token?: string; // server-generated opaque token
  payload_schema?: unknown; // JSON Schema
  payload?: unknown;
  expires_at?: string;
  timeout_seconds?: number | null;

  // Completion tracking (for race disambiguation)
  completed_at?: string;

  // Externalized result fetch. Present on operations whose deferred fields
  // live in S3 (sentinel string in `result`/`payload`/etc). Capable SDKs
  // verify the envelope, GET the URL, and decompress; the server omits this
  // for incapable SDKs, in which case the SDK falls back to fetchDeferred.
  presigned?: PresignedBlock;

  created_at: string;
}

/**
 * Block returned by the server alongside an externalized operation. Signed
 * with the `presigned-response-v1` HKDF subkey so the SDK can verify
 * authenticity before any S3 fetch.
 */
export interface PresignedBlock {
  url: string;
  expires_at: string; // ISO timestamp
  compressed_checksum: string; // "sha256:<base64>"
  compressed_size: number;
  uncompressed_size: number;
  compression: "zstd";
  compression_level: number;
  zstd_version: string;
  envelope_sig: string; // HMAC over the block excluding this field
}

/**
 * Universal-fallback response for `fetchDeferred`. The full bag of an
 * operation's deferred fields, server-decompressed. One round-trip per
 * operation regardless of how many fields were deferred.
 */
export interface DeferredFieldsResponse {
  fields: Record<string, unknown>;
}

// === Request/Response Types ===

export interface CreateExecutionRequest {
  name: string;
  input: unknown;
  metadata?: Record<string, unknown>;
  inbox?: string;
  idempotency_key?: string;
}

export interface CreateExecutionResponse {
  id: string;
  name: string;
  status: ExecutionStatus;
  inbox?: string | null;
  idempotency_key?: string | null;
  created_at: string;
}

export interface ClaimDueOptions {
  /** Caller-chosen namespace scoping which executions to check (matches `inbox` on `create`). */
  namespace: string;
  /** Maximum number of due executions to claim in one call. */
  limit?: number;
  /** How long a claimed item stays reserved before another caller can claim it, in seconds. */
  claimSeconds?: number;
  /** Optional signal to cancel the request or retry backoff. */
  signal?: AbortSignal;
}

/** One due execution returned by `claimDue`. */
export interface ClaimedExecution {
  /** Execution identifier to pass to `checkout` or `runTick`. */
  executionId: string;
  /**
   * Opaque claim handle returned by the backend. Pass it to `checkout` (as
   * `lease_token`) or `runTick` (as `leaseToken`) when adopting the claim.
   */
  claim?: string;
  /** Durable workflow name, so multi-workflow runners can load the right handler before checkout. */
  name?: string;
  /** Execution metadata supplied on `create`, if needed for routing before checkout. */
  metadata?: Record<string, unknown> | null;
}

export interface ClaimDueResult {
  /** Due executions, oldest due first. */
  items: ClaimedExecution[];
  /**
   * Optional ISO-8601 timestamp hint: if polling, check back no later than
   * this time. Backends that do not compute a next wake time omit it. Push
   * signals (such as SSE) can wake a runner earlier without changing this
   * contract.
   */
  nextCheckAt?: string;
}

export interface CheckoutRequest {
  resume_url?: string;
  resume_url_delivery_state?: "awaiting_delivery";
  lease_token?: string;
}

export type CheckoutResponse =
  | {
      leased: true;
      lease_token: string;
      execution: Execution;
      operations: Operation[];
    }
  | { leased: false };

export interface CheckpointRequest {
  lease_token: string;
  operation: {
    name: string;
    type: OperationType;
    status: CheckpointOperationStatus;
    result?: unknown;
    error?: unknown;
    retry_count?: number;
    max_attempts?: number;
    next_retry_at?: string;
    error_metadata?: ErrorMetadata; // failed or exhausted steps
    resume_at?: string; // renamed from wait_until
    /**
     * Wait duration as an offset; the server stamps resume_at from its own
     * clock. Mutually exclusive with resume_at on a wait operation.
     */
    duration_seconds?: number;
    // callback_token generated server-side for callback operations
    payload_schema?: unknown;
    /** Sent only on v0; mutually exclusive with timeout_seconds. */
    expires_at?: string;
    /**
     * Callback deadline as an offset; the server stamps expires_at from its
     * own clock. Sent only on the wire v1 path.
     */
    timeout_seconds?: number;
  };
  // wake_at computed server-side from pending operations
}

export interface CheckpointResponse {
  ok: true;
  /** The created/updated operation with all server-generated fields. */
  operation: Operation;
}

export interface ReleaseRequest {
  lease_token: string;
  status: ExecutionStatus;
  output?: unknown;
  error?: unknown;
  run_state?: RunStateDirective;
  // wake_at computed server-side from pending operations + resume_url_delivery_state
}

export interface ReleaseResponse {
  ok: true;
  done: boolean; // true if status is completed|failed
}

/** Callback payload - the body IS the payload (no wrapper). */
export type CallbackRequest = unknown;

export type CallbackResponse =
  | { ok: true }
  | { error: "validation_failed"; details: unknown[] }
  | { error: "not_found" };

// === Client Interface ===

export interface DurableClient {
  /**
   * Base URL for constructing callback URLs.
   * SDK constructs full URL as `${callbackBaseUrl}/${token}`.
   * Examples: "https://api.example.com/callbacks", "memory://callbacks"
   */
  readonly callbackBaseUrl: string;

  /** Create a new execution. Returns server-generated UUIDv7. */
  create(req: CreateExecutionRequest): Promise<CreateExecutionResponse>;

  /**
   * Store resume URL, acquire lease, fetch state.
   *
   * The server is the authority on operation state. Implementations must
   * return operations with up-to-date statuses (e.g., elapsed waits marked
   * as completed). The SDK replays the journal as returned — it does not
   * independently evaluate whether operations have expired or completed.
   * This avoids race non-determinism from multiple clocks evaluating the
   * same deadlines.
   */
  checkout(
    executionId: string,
    req?: CheckoutRequest,
  ): Promise<CheckoutResponse>;

  /** Record operation progress. Extends lease. Returns created/updated operation. */
  checkpoint(
    executionId: string,
    req: CheckpointRequest,
  ): Promise<CheckpointResponse>;

  /** Release lease, update status. Returns done flag. */
  release(executionId: string, req: ReleaseRequest): Promise<ReleaseResponse>;

  /** Deliver callback payload. */
  callback(token: string, req: CallbackRequest): Promise<CallbackResponse>;

  /**
   * Optional: server-side fallback for externalized results. The runner
   * invokes this internally when a sentinel-bearing operation can't be
   * fetched via its presigned URL (expired, 403, integrity mismatch) or
   * decoded after the fetch.
   * Clients that never produce sentinels (memory, filesystem) may omit
   * it; clients that do (the REST client against the durable execution
   * backend) must implement it.
   *
   * Throw `DeferredReadUnavailableError` when the read failed for a reason
   * that may pass. The tick then ends without releasing the execution, so a
   * later tick can read the result again.
   */
  fetchDeferred?: (
    executionId: string,
    operationId: string,
    leaseToken: string,
  ) => Promise<DeferredFieldsResponse>;
}

/**
 * Optional capability for adapters that can discover and claim due executions
 * in a caller-chosen namespace (for example, `RestClient` against Zapier's
 * hosted runner or a local SQLite adapter).
 *
 * Kept separate from `DurableClient` so simple single-run test doubles
 * (`MemoryClient`, `FilesystemClient`) do not have to track wake times.
 */
export interface DueExecutionSource extends DurableClient {
  /** Claim due executions in `options.namespace`, oldest due first. */
  claimDue(options: ClaimDueOptions): Promise<ClaimDueResult>;
}
