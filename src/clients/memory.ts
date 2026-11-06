/**
 * In-memory DurableClient implementation for testing.
 */

import { randomBytes } from "node:crypto";
import Ajv from "ajv";
import { v7 as generateUuidV7 } from "uuid";
import { type Clock, defaultClock } from "../context";
import { deriveOperationId } from "../attribution";
import { SDK_WIRE_VERSION_MAX } from "../wire-version";
import { CallbackConflictError, CallbackExpiredError } from "../errors";
import {
  applyCheckpointUpdate,
  classifyDelivery,
  resolveDeadlineFields,
  resolveResumeAt,
  settleElapsedDeadlines,
} from "./shared";
import type {
  DurableClient,
  CreateExecutionRequest,
  CreateExecutionResponse,
  CheckoutRequest,
  CheckoutResponse,
  CheckpointRequest,
  CheckpointResponse,
  ReleaseRequest,
  ReleaseResponse,
  CallbackRequest,
  CallbackResponse,
  Execution,
  Operation,
} from "../types";

// Ajv instance for JSON Schema validation
const AjvClass = (Ajv as unknown as { default?: typeof Ajv }).default || Ajv;
const ajv = new AjvClass({ allErrors: true });

export class MemoryClient implements DurableClient {
  readonly callbackBaseUrl = "memory://callbacks";

  private executions = new Map<string, Execution>();
  private operations = new Map<string, Operation[]>();
  /** `inbox\0idempotency_key` -> execution id, for ensure-by-key creates. */
  private ensured = new Map<string, string>();
  private callbackIndex = new Map<
    string,
    { executionId: string; name: string }
  >();
  private logging = false;
  private clock: Clock;
  private wireVersion: number;

  constructor(options?: {
    /** Clock used for wait auto-completion at checkout and for callback
     *  expiry / completed_at. When using a mock clock in tests, pass the
     *  same instance to runTick(). */
    clock?: Clock;
    wireVersion?: number;
  }) {
    this.clock = options?.clock ?? defaultClock;
    this.wireVersion = options?.wireVersion ?? SDK_WIRE_VERSION_MAX;
  }

  setLogging(enabled: boolean): void {
    this.logging = enabled;
  }

  private log(msg: string): void {
    if (this.logging) {
      console.log(`  [memory-client] ${msg}`);
    }
  }

  async create(req: CreateExecutionRequest): Promise<CreateExecutionResponse> {
    // An inbox plus an idempotency key makes create an ensure: the pair maps to
    // at most one execution, so a replayed event resumes the original instead of
    // forking a second one. Either half alone does not dedupe.
    const ensureKey =
      req.inbox && req.idempotency_key
        ? `${req.inbox}\u0000${req.idempotency_key}`
        : null;
    const ensured = ensureKey ? this.ensured.get(ensureKey) : undefined;
    if (ensured) {
      const existing = this.executions.get(ensured)!;
      this.log(`create: ${ensured} (ensure matched)`);
      return {
        id: existing.id,
        name: existing.name,
        status: existing.status,
        inbox: req.inbox,
        idempotency_key: req.idempotency_key,
        created_at: existing.created_at,
      };
    }

    const id = generateUuidV7();
    const execution: Execution = {
      id,
      name: req.name,
      status: "running",
      input: req.input,
      metadata: req.metadata,
      wire_version: this.wireVersion,
      created_at: new Date().toISOString(),
    };
    this.executions.set(id, execution);
    this.operations.set(id, []);
    if (ensureKey) this.ensured.set(ensureKey, id);
    this.log(`create: ${id}`);
    return {
      id,
      name: req.name,
      status: "running",
      inbox: req.inbox,
      idempotency_key: req.idempotency_key,
      created_at: execution.created_at,
    };
  }

  async checkout(
    executionId: string,
    req?: CheckoutRequest,
  ): Promise<CheckoutResponse> {
    const execution = this.executions.get(executionId);
    if (!execution) {
      return { leased: false };
    }

    // Simple lease - always grant in memory mode
    const leaseToken = generateUuidV7();
    execution.lease_token = leaseToken;
    execution.lease_expires_at = new Date(
      Date.now() + 15 * 60 * 1000,
    ).toISOString();

    if (req?.resume_url) {
      execution.resume_url = req.resume_url;
    }
    if (req?.resume_url_delivery_state) {
      execution.resume_url_delivery_state = req.resume_url_delivery_state;
    }

    const ops = this.operations.get(executionId) ?? [];

    // Auto-complete elapsed pending waits (mirrors server behaviour).
    const now = this.clock.now();
    for (const op of ops) {
      if (
        op.type === "wait" &&
        op.status === "pending" &&
        op.resume_at &&
        new Date(op.resume_at).getTime() <= now
      ) {
        op.status = "completed";
        op.completed_at = op.resume_at;
      }
    }

    // Mirrors server behaviour.
    settleElapsedDeadlines(ops, now);

    this.log(`checkout: ${executionId}, ${ops.length} operations`);

    return {
      leased: true,
      lease_token: leaseToken,
      execution,
      operations: ops,
    };
  }

  async checkpoint(
    executionId: string,
    req: CheckpointRequest,
  ): Promise<CheckpointResponse> {
    const ops = this.operations.get(executionId) ?? [];
    const existing = ops.find((op) => op.name === req.operation.name);

    let op: Operation;

    if (existing) {
      // Update existing (see shared.ts applyCheckpointUpdate).
      applyCheckpointUpdate(existing, req.operation);
      op = existing;
      this.log(
        `checkpoint (update): ${req.operation.name} -> ${existing.status}`,
      );
    } else {
      // Insert new - generate callback_token server-side for callback ops
      // Local adapters use simple hex tokens (no version byte)
      const callbackToken =
        req.operation.type === "callback"
          ? randomBytes(11).toString("hex")
          : undefined;

      const nowMs = this.clock.now();
      const deadline = resolveDeadlineFields(req.operation, nowMs);

      op = {
        id: deriveOperationId(executionId, req.operation.name),
        execution_id: executionId,
        name: req.operation.name,
        type: req.operation.type,
        status: req.operation.status,
        result: req.operation.result,
        error: req.operation.error,
        retry_count: req.operation.retry_count ?? 0,
        max_attempts: req.operation.max_attempts,
        next_retry_at: req.operation.next_retry_at,
        resume_at: resolveResumeAt(req.operation, nowMs),
        callback_token: callbackToken,
        payload_schema: req.operation.payload_schema,
        expires_at: deadline.expires_at,
        timeout_seconds: deadline.timeout_seconds,
        created_at: new Date().toISOString(),
      };
      ops.push(op);
      this.operations.set(executionId, ops);
      this.log(
        `checkpoint (insert): ${req.operation.name} -> ${req.operation.status}`,
      );

      // Index callback token
      if (op.callback_token) {
        this.callbackIndex.set(op.callback_token, {
          executionId,
          name: op.name,
        });
      }
    }

    return { ok: true, operation: op };
  }

  async release(
    executionId: string,
    req: ReleaseRequest,
  ): Promise<ReleaseResponse> {
    const execution = this.executions.get(executionId);
    if (execution) {
      execution.status = req.status;
      execution.output = req.output;
      execution.error = req.error;
      execution.lease_token = undefined;
      execution.lease_expires_at = undefined;
    }

    const done = req.status === "completed" || req.status === "failed";
    this.log(`release: ${executionId} -> ${req.status}, done=${done}`);
    return { ok: true, done };
  }

  async callback(
    token: string,
    req: CallbackRequest,
  ): Promise<CallbackResponse> {
    const index = this.callbackIndex.get(token);
    if (!index) {
      return { error: "not_found" };
    }

    const ops = this.operations.get(index.executionId) ?? [];
    const op = ops.find((o) => o.name === index.name);
    if (!op) {
      return { error: "not_found" };
    }

    // Deadline classification happens before payload validation (mirrors
    // the server: expiry is decided from ingress time, and dead-callback
    // paths never compile attacker-controllable schemas).
    const verdict = classifyDelivery(op, this.clock.now());
    if (verdict === "refuse_settled") {
      throw new CallbackConflictError(token);
    }
    if (verdict === "expire_and_refuse") {
      // Decided-once: journal the verdict before refusing (see classifyDelivery)
      op.status = "expired";
      this.log(`callback expired on late delivery: ${token} -> ${index.name}`);
      throw new CallbackExpiredError(token);
    }
    if (verdict === "refuse_expired") {
      throw new CallbackExpiredError(token);
    }

    // Validate payload against schema (if present) - matches API behavior
    // req IS the payload (no wrapper) - third-party systems send raw payloads
    if (op.payload_schema) {
      const validate = ajv.compile(op.payload_schema as object);
      if (!validate(req)) {
        return { error: "validation_failed", details: validate.errors ?? [] };
      }
    }

    op.status = "completed";
    op.payload = req;
    op.completed_at = new Date(this.clock.now()).toISOString(); // For race disambiguation
    this.log(`callback delivered: ${token} -> ${index.name}`);

    return { ok: true };
  }

  // Test helpers
  getExecution(id: string): Execution | undefined {
    return this.executions.get(id);
  }

  getOperations(executionId: string): Operation[] {
    return this.operations.get(executionId) ?? [];
  }

  // Simulate callback delivery for testing (payload IS the body, no wrapper)
  async deliverCallback(token: string, payload: unknown): Promise<boolean> {
    try {
      const result = await this.callback(token, payload);
      return "ok" in result;
    } catch (err) {
      if (
        err instanceof CallbackExpiredError ||
        err instanceof CallbackConflictError
      ) {
        return false;
      }
      throw err;
    }
  }
}
