/**
 * Runs the exported required semantic suites against the built-in in-process
 * adapters, runs both required and opt-in Zapier compatibility suites against
 * a strict reference `DueExecutionSource` double, and pins the known
 * permissiveness of `MemoryClient` under the opt-in compatibility suite.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { v7 as generateUuidV7 } from "uuid";
import {
  ExecutionTerminalError,
  IdempotencyConflictError,
  LeaseConflictError,
} from "../errors";
import {
  dueExecutionSourceContractCases,
  durableClientContractCases,
  zapierClientCompatibilityCases,
  zapierDueSourceCompatibilityCases,
  type DurableContractClock,
} from "../testing";
import type {
  CallbackRequest,
  CallbackResponse,
  CheckpointRequest,
  CheckpointResponse,
  CheckoutRequest,
  CheckoutResponse,
  ClaimDueOptions,
  ClaimDueResult,
  CreateExecutionRequest,
  CreateExecutionResponse,
  DueExecutionSource,
  Execution,
  Operation,
  ReleaseRequest,
  ReleaseResponse,
} from "../types";
import { FilesystemClient } from "./filesystem";
import { MemoryClient } from "./memory";

describe("MemoryClient core contract", () => {
  for (const testCase of durableClientContractCases({
    createClient: ({ clock }) => new MemoryClient({ clock }),
  })) {
    it(testCase.name, testCase.run);
  }
});

describe("FilesystemClient core contract", () => {
  const dirs = new WeakMap<FilesystemClient, string>();

  for (const testCase of durableClientContractCases({
    createClient: ({ clock }) => {
      const baseDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "zapier-durable-contract-"),
      );
      const client = new FilesystemClient({ baseDir, clock });
      dirs.set(client, baseDir);
      return client;
    },
    cleanup: (client) => {
      const baseDir = dirs.get(client);
      if (baseDir) fs.rmSync(baseDir, { recursive: true, force: true });
    },
  })) {
    it(testCase.name, testCase.run);
  }
});

/**
 * Minimal strict `DueExecutionSource` wrapping `MemoryClient` for exercising
 * both the required semantic suites and the opt-in Zapier hosted-runner
 * compatibility suites in-process, including `nextCheckAt` hints.
 */
function createStrictReferenceDueSource(
  clock: DurableContractClock,
): DueExecutionSource {
  const inner = new MemoryClient({ clock });
  const meta = new Map<
    string,
    {
      req: CreateExecutionRequest;
      namespace: string | null;
      idempotencyKey: string | null;
      status: Execution["status"];
      wakeAtMs: number | null;
      leaseToken: string | null;
      leaseExpiresAtMs: number | null;
      createdAt: string;
    }
  >();
  const ensureIndex = new Map<string, string>();
  const tokenToExecution = new Map<string, string>();

  function projectWakeAtMs(ops: Operation[]): number | null {
    let earliest: number | null = null;
    const consider = (iso: string | undefined) => {
      if (!iso) return;
      const ms = Date.parse(iso);
      if (!Number.isNaN(ms) && (earliest === null || ms < earliest)) {
        earliest = ms;
      }
    };
    for (const op of ops) {
      if (op.type === "wait" && op.status === "pending") {
        consider(op.resume_at);
      } else if (
        op.type === "step" &&
        op.status === "failed" &&
        op.max_attempts !== undefined &&
        op.retry_count < op.max_attempts
      ) {
        consider(op.next_retry_at);
      } else if (
        op.type === "callback" &&
        op.status === "pending" &&
        op.timeout_seconds != null
      ) {
        consider(op.expires_at);
      }
    }
    return earliest;
  }

  function hasLiveLease(entry: {
    leaseToken: string | null;
    leaseExpiresAtMs: number | null;
  }): boolean {
    return (
      entry.leaseToken !== null &&
      entry.leaseExpiresAtMs !== null &&
      entry.leaseExpiresAtMs >= clock.now()
    );
  }

  function nextAvailableAtMs(namespace: string, now: number): number | null {
    let earliest: number | null = null;
    for (const entry of meta.values()) {
      if (entry.namespace !== namespace) continue;
      if (entry.status !== "running" && entry.status !== "waiting") continue;
      if (entry.wakeAtMs === null) continue;
      const availableAt = Math.max(
        entry.wakeAtMs,
        entry.leaseExpiresAtMs ?? -Infinity,
      );
      if (availableAt > now && (earliest === null || availableAt < earliest)) {
        earliest = availableAt;
      }
    }
    return earliest;
  }

  return {
    callbackBaseUrl: inner.callbackBaseUrl,

    async create(
      req: CreateExecutionRequest,
    ): Promise<CreateExecutionResponse> {
      const key =
        req.inbox && req.idempotency_key
          ? `${req.inbox}\u0000${req.idempotency_key}`
          : null;
      if (key) {
        const existingId = ensureIndex.get(key);
        if (existingId) {
          const existing = meta.get(existingId)!;
          if (
            existing.req.name !== req.name ||
            JSON.stringify(existing.req.input) !== JSON.stringify(req.input) ||
            JSON.stringify(existing.req.metadata ?? null) !==
              JSON.stringify(req.metadata ?? null)
          ) {
            throw new IdempotencyConflictError(
              req.inbox ?? "",
              req.idempotency_key ?? "",
            );
          }
        }
      }
      const created = await inner.create(req);
      if (!meta.has(created.id)) {
        meta.set(created.id, {
          req,
          namespace: req.inbox ?? null,
          idempotencyKey: req.idempotency_key ?? null,
          status: created.status,
          wakeAtMs: clock.now(),
          leaseToken: null,
          leaseExpiresAtMs: null,
          createdAt: created.created_at,
        });
        if (key) ensureIndex.set(key, created.id);
      }
      return created;
    },

    async claimDue(options: ClaimDueOptions): Promise<ClaimDueResult> {
      const now = clock.now();
      const limit = Math.min(Math.max(options.limit ?? 25, 1), 100);
      const claimSeconds = Math.min(
        Math.max(options.claimSeconds ?? 300, 10),
        3600,
      );

      const candidates = [...meta.entries()]
        .filter(([, entry]) => {
          if (entry.namespace !== options.namespace) return false;
          if (entry.status !== "running" && entry.status !== "waiting") {
            return false;
          }
          if (entry.wakeAtMs === null) return false;
          const availableAt = Math.max(
            entry.wakeAtMs,
            entry.leaseExpiresAtMs ?? -Infinity,
          );
          return availableAt <= now;
        })
        .sort(([idA, a], [idB, b]) => {
          const availA = Math.max(a.wakeAtMs!, a.leaseExpiresAtMs ?? -Infinity);
          const availB = Math.max(b.wakeAtMs!, b.leaseExpiresAtMs ?? -Infinity);
          return availA - availB || idA.localeCompare(idB);
        })
        .slice(0, limit);

      const token = candidates.length > 0 ? generateUuidV7() : undefined;
      const expiresAtMs = now + claimSeconds * 1000;

      const items = candidates.map(([id, entry]) => {
        entry.leaseToken = token!;
        entry.leaseExpiresAtMs = expiresAtMs;
        return {
          executionId: id,
          claim: token!,
          name: entry.req.name,
          ...(entry.req.metadata !== undefined
            ? { metadata: entry.req.metadata }
            : {}),
        };
      });

      const nextMs = nextAvailableAtMs(options.namespace, now);
      return {
        items,
        ...(nextMs !== null
          ? { nextCheckAt: new Date(nextMs).toISOString() }
          : {}),
      };
    },

    async checkout(
      executionId: string,
      req?: CheckoutRequest,
    ): Promise<CheckoutResponse> {
      const entry = meta.get(executionId);
      if (!entry) return { leased: false };
      if (entry.status === "completed" || entry.status === "failed") {
        throw new ExecutionTerminalError(executionId);
      }
      if (
        hasLiveLease(entry) &&
        (!req?.lease_token || req.lease_token !== entry.leaseToken)
      ) {
        return { leased: false };
      }
      const res = await inner.checkout(executionId, req);
      if (res.leased) {
        entry.leaseToken = res.lease_token;
        entry.leaseExpiresAtMs = clock.now() + 15 * 60 * 1000;
      }
      return res;
    },

    async checkpoint(
      executionId: string,
      req: CheckpointRequest,
    ): Promise<CheckpointResponse> {
      const entry = meta.get(executionId);
      if (!entry || entry.leaseToken !== req.lease_token) {
        throw new LeaseConflictError(executionId);
      }
      const res = await inner.checkpoint(executionId, req);
      if (res.operation.callback_token) {
        tokenToExecution.set(res.operation.callback_token, executionId);
      }
      return res;
    },

    async release(
      executionId: string,
      req: ReleaseRequest,
    ): Promise<ReleaseResponse> {
      const entry = meta.get(executionId);
      if (!entry || entry.leaseToken !== req.lease_token) {
        throw new LeaseConflictError(executionId);
      }
      const res = await inner.release(executionId, req);
      entry.status = req.status;
      entry.leaseToken = null;
      entry.leaseExpiresAtMs = null;
      entry.wakeAtMs = res.done
        ? null
        : projectWakeAtMs(inner.getOperations(executionId));
      return res;
    },

    async callback(
      token: string,
      req: CallbackRequest,
    ): Promise<CallbackResponse> {
      const res = await inner.callback(token, req);
      if ("ok" in res && res.ok) {
        const executionId = tokenToExecution.get(token);
        const entry = executionId ? meta.get(executionId) : undefined;
        if (
          entry &&
          entry.status !== "completed" &&
          entry.status !== "failed"
        ) {
          entry.wakeAtMs = clock.now();
        }
      }
      return res;
    },
  };
}

describe("Strict reference DueExecutionSource (core + Zapier compatibility)", () => {
  const opts = {
    createClient: ({ clock }: { clock: DurableContractClock }) =>
      createStrictReferenceDueSource(clock),
  };

  for (const testCase of [
    ...durableClientContractCases(opts),
    ...dueExecutionSourceContractCases(opts),
    ...zapierClientCompatibilityCases(opts),
    ...zapierDueSourceCompatibilityCases(opts),
  ]) {
    it(testCase.name, testCase.run);
  }
});

describe("Opt-in Zapier compatibility checks detect permissive adapter drift", () => {
  it("flags MemoryClient under the three hosted-runner checks", async () => {
    const compatCases = zapierClientCompatibilityCases({
      createClient: ({ clock }) => new MemoryClient({ clock }),
    });
    const failures: string[] = [];
    for (const testCase of compatCases) {
      try {
        await testCase.run();
      } catch {
        failures.push(testCase.name);
      }
    }
    expect(failures).toEqual([
      "create rejects conflicting payload for the same inbox and idempotency_key",
      "checkout enforces exclusive leases and adopts matching lease_token",
      "checkout throws ExecutionTerminalError for completed or failed executions",
    ]);
  });
});

/**
 * Rethrows every error as an instance of an unrelated class with the same
 * `name`, the way an external adapter's errors look to the separately bundled
 * `@zapier/zapier-durable/testing` entry point (its own copy of each class).
 */
function withforeignErrorClassCopies<T extends object>(client: T): T {
  const foreignClasses = new Map<string, new (message: string) => Error>();
  const toForeignCopy = (error: unknown): unknown => {
    if (!(error instanceof Error)) return error;
    let foreignErrorClass = foreignClasses.get(error.name);
    if (!foreignErrorClass) {
      const name = error.name;
      foreignErrorClass = class extends Error {
        constructor(message: string) {
          super(message);
          this.name = name;
        }
      };
      foreignClasses.set(name, foreignErrorClass);
    }
    return Object.assign(new foreignErrorClass(error.message), error);
  };
  return new Proxy(client, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        try {
          return await value.apply(target, args);
        } catch (error) {
          throw toForeignCopy(error);
        }
      };
    },
  });
}

describe("Core contract accepts errors from a separately bundled copy of the error classes", () => {
  for (const testCase of durableClientContractCases({
    createClient: ({ clock }) =>
      withforeignErrorClassCopies(new MemoryClient({ clock })),
  })) {
    it(testCase.name, testCase.run);
  }
});
