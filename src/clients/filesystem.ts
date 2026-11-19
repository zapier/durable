/**
 * Filesystem-based DurableClient implementation for local development and CLI.
 *
 * Storage structure:
 * .zapier-durable/
 *   executions/
 *     {execution_id}/
 *       execution.json
 *       operations.json
 *   callbacks/
 *     {callback_token}.json
 */

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import Ajv from "ajv";
import { v7 as generateUuidV7 } from "uuid";
import { type Clock, defaultClock } from "../context";
import { deriveOperationId } from "../attribution";
import { SDK_WIRE_VERSION_MAX } from "../wire-version";
import {
  CallbackConflictError,
  CallbackExpiredError,
  DurableValidationError,
} from "../errors";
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

export interface FilesystemClientOptions {
  /** Base directory for storage (default: .zapier-durable) */
  baseDir?: string;
  /** Enable debug logging */
  logging?: boolean;
  /** Clock used for wait auto-completion at checkout and for callback
   *  expiry / completed_at. When using a mock clock in tests, pass the
   *  same instance to runTick(). */
  clock?: Clock;
  wireVersion?: number;
}

interface StoredExecution extends Execution {
  inbox?: string;
  idempotency_key?: string;
}

/**
 * Execution IDs and callback tokens can come from outside the process, for
 * example from a webhook body. Each one becomes a file or folder name, so it
 * must be one plain name. A path separator, ".", or ".." would let the path
 * leave the storage folder.
 */
function assertPlainFileName({
  value,
  label,
}: {
  value: string;
  label: string;
}): void {
  const plain =
    value !== "" &&
    value !== "." &&
    value !== ".." &&
    path.basename(value) === value;
  if (!plain) {
    throw new DurableValidationError(
      value,
      `FilesystemClient refuses the ${label} ${JSON.stringify(value)}. It must be one plain file name, with no path separator, and not "." or "..".`,
    );
  }
}

export class FilesystemClient implements DurableClient {
  private baseDir: string;
  private logging: boolean;
  private clock: Clock;
  private wireVersion: number;

  /**
   * Base URL for constructing callback URLs.
   * For filesystem client, uses file:// protocol.
   */
  get callbackBaseUrl(): string {
    return `file://${path.resolve(this.baseDir, "callbacks")}`;
  }

  constructor(options: FilesystemClientOptions = {}) {
    this.baseDir = options.baseDir ?? ".zapier-durable";
    this.logging = options.logging ?? false;
    this.clock = options.clock ?? defaultClock;
    this.wireVersion = options.wireVersion ?? SDK_WIRE_VERSION_MAX;
    this.ensureDirectories();
  }

  setLogging(enabled: boolean): void {
    this.logging = enabled;
  }

  private log(msg: string): void {
    if (this.logging) {
      console.log(`  [fs-client] ${msg}`);
    }
  }

  private ensureDirectories(): void {
    const dirs = [
      this.baseDir,
      path.join(this.baseDir, "executions"),
      path.join(this.baseDir, "callbacks"),
    ];
    for (const dir of dirs) {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
    }
  }

  private executionDir(executionId: string): string {
    assertPlainFileName({ value: executionId, label: "execution ID" });
    return path.join(this.baseDir, "executions", executionId);
  }

  private executionFile(executionId: string): string {
    return path.join(this.executionDir(executionId), "execution.json");
  }

  private operationsFile(executionId: string): string {
    return path.join(this.executionDir(executionId), "operations.json");
  }

  private callbackFile(token: string): string {
    assertPlainFileName({ value: token, label: "callback token" });
    return path.join(this.baseDir, "callbacks", `${token}.json`);
  }

  private readExecution(executionId: string): StoredExecution | null {
    const file = this.executionFile(executionId);
    if (!fs.existsSync(file)) {
      return null;
    }
    return JSON.parse(fs.readFileSync(file, "utf-8"));
  }

  private writeExecution(execution: StoredExecution): void {
    const dir = this.executionDir(execution.id);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(
      this.executionFile(execution.id),
      JSON.stringify(execution, null, 2),
    );
  }

  private readOperations(executionId: string): Operation[] {
    const file = this.operationsFile(executionId);
    if (!fs.existsSync(file)) {
      return [];
    }
    return JSON.parse(fs.readFileSync(file, "utf-8"));
  }

  private writeOperations(executionId: string, operations: Operation[]): void {
    const dir = this.executionDir(executionId);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(
      this.operationsFile(executionId),
      JSON.stringify(operations, null, 2),
    );
  }

  private readCallback(
    token: string,
  ): { executionId: string; name: string } | null {
    const file = this.callbackFile(token);
    if (!fs.existsSync(file)) {
      return null;
    }
    return JSON.parse(fs.readFileSync(file, "utf-8"));
  }

  private writeCallback(
    token: string,
    data: { executionId: string; name: string },
  ): void {
    fs.writeFileSync(this.callbackFile(token), JSON.stringify(data, null, 2));
  }

  async create(req: CreateExecutionRequest): Promise<CreateExecutionResponse> {
    if (req.inbox && req.idempotency_key) {
      for (const executionId of this.listExecutions()) {
        const existing = this.readExecution(executionId);
        if (
          existing?.inbox === req.inbox &&
          existing.idempotency_key === req.idempotency_key
        ) {
          this.log(`create: ${executionId} (ensure matched)`);
          return {
            id: existing.id,
            name: existing.name,
            status: existing.status,
            inbox: existing.inbox,
            idempotency_key: existing.idempotency_key,
            created_at: existing.created_at,
          };
        }
      }
    }

    const id = generateUuidV7();
    const execution: StoredExecution = {
      id,
      name: req.name,
      status: "running",
      input: req.input,
      metadata: req.metadata,
      inbox: req.inbox,
      idempotency_key: req.idempotency_key,
      wire_version: this.wireVersion,
      created_at: new Date().toISOString(),
    };

    this.writeExecution(execution);
    this.writeOperations(id, []);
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
    const execution = this.readExecution(executionId);
    if (!execution) {
      return { leased: false };
    }

    // Simple lease - always grant in filesystem mode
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

    this.writeExecution(execution);

    const ops = this.readOperations(executionId);

    // Auto-complete elapsed pending waits (mirrors server behaviour).
    const now = this.clock.now();
    let opsChanged = false;
    for (const op of ops) {
      if (
        op.type === "wait" &&
        op.status === "pending" &&
        op.resume_at &&
        new Date(op.resume_at).getTime() <= now
      ) {
        op.status = "completed";
        op.completed_at = op.resume_at;
        opsChanged = true;
      }
    }

    // Mirrors server behaviour.
    if (settleElapsedDeadlines(ops, now)) {
      opsChanged = true;
    }

    if (opsChanged) {
      this.writeOperations(executionId, ops);
    }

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
    const ops = this.readOperations(executionId);
    const existingIndex = ops.findIndex((op) => op.name === req.operation.name);

    let op: Operation;

    if (existingIndex >= 0) {
      // Update existing (see shared.ts applyCheckpointUpdate).
      const existing = ops[existingIndex];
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
      this.log(
        `checkpoint (insert): ${req.operation.name} -> ${req.operation.status}`,
      );

      // Index callback token
      if (op.callback_token) {
        this.writeCallback(op.callback_token, { executionId, name: op.name });
      }
    }

    this.writeOperations(executionId, ops);
    return { ok: true, operation: op };
  }

  async release(
    executionId: string,
    req: ReleaseRequest,
  ): Promise<ReleaseResponse> {
    const execution = this.readExecution(executionId);
    if (execution) {
      execution.status = req.status;
      execution.output = req.output;
      execution.error = req.error;
      execution.lease_token = undefined;
      execution.lease_expires_at = undefined;
      this.writeExecution(execution);
    }

    const done = req.status === "completed" || req.status === "failed";
    this.log(`release: ${executionId} -> ${req.status}, done=${done}`);
    return { ok: true, done };
  }

  async callback(
    token: string,
    req: CallbackRequest,
  ): Promise<CallbackResponse> {
    const index = this.readCallback(token);
    if (!index) {
      return { error: "not_found" };
    }

    const ops = this.readOperations(index.executionId);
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
      this.writeOperations(index.executionId, ops);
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
    this.writeOperations(index.executionId, ops);
    this.log(`callback delivered: ${token} -> ${index.name}`);

    return { ok: true };
  }

  // Helper methods for CLI

  /**
   * Get an execution by ID. Returns null if not found.
   */
  getExecution(executionId: string): Execution | null {
    return this.readExecution(executionId);
  }

  /**
   * Get all operations for an execution.
   */
  getOperations(executionId: string): Operation[] {
    return this.readOperations(executionId);
  }

  /**
   * List all execution IDs in the store.
   */
  listExecutions(): string[] {
    const dir = path.join(this.baseDir, "executions");
    if (!fs.existsSync(dir)) {
      return [];
    }
    return fs.readdirSync(dir).filter((name) => {
      const stat = fs.statSync(path.join(dir, name));
      return stat.isDirectory();
    });
  }

  /**
   * Delete an execution and its operations.
   */
  deleteExecution(executionId: string): boolean {
    const dir = this.executionDir(executionId);
    if (!fs.existsSync(dir)) {
      return false;
    }
    fs.rmSync(dir, { recursive: true });
    return true;
  }

  /**
   * Clean up all data (useful for tests).
   */
  clear(): void {
    if (fs.existsSync(this.baseDir)) {
      fs.rmSync(this.baseDir, { recursive: true });
    }
    this.ensureDirectories();
  }
}
