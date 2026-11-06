/**
 * Shared callback deadline logic (clients/shared.ts) exercised through both
 * in-process clients (memory + filesystem) so neither copy can drift.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MockClock } from "../test-helpers/mock-clock";
import { SDK_WIRE_VERSION_MAX } from "../wire-version";
import { CallbackExpiredError } from "../errors";
import type { DurableClient, Execution, Operation } from "../types";
import { FilesystemClient } from "./filesystem";
import { MemoryClient } from "./memory";

interface TestableClient extends DurableClient {
  getExecution(id: string): Execution | null | undefined;
  getOperations(executionId: string): Operation[];
}

interface Harness {
  name: string;
  make(clock: MockClock, wireVersion?: number): TestableClient;
}

let fsBaseDir: string;

const harnesses: Harness[] = [
  {
    name: "MemoryClient",
    make: (clock, wireVersion) => new MemoryClient({ clock, wireVersion }),
  },
  {
    name: "FilesystemClient",
    make: (clock, wireVersion) =>
      new FilesystemClient({ baseDir: fsBaseDir, clock, wireVersion }),
  },
];

beforeEach(() => {
  fsBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), "zapier-durable-ddl-"));
});

afterEach(() => {
  fs.rmSync(fsBaseDir, { recursive: true, force: true });
});

async function setupPendingCallback(
  client: TestableClient,
  opts: { timeoutSeconds?: number } = {},
): Promise<{ executionId: string; op: Operation }> {
  const { id } = await client.create({ name: "cb-exec", input: {} });
  const res = await client.checkpoint(id, {
    lease_token: "test-lease",
    operation: {
      name: "approval",
      type: "callback",
      status: "pending",
      ...(opts.timeoutSeconds !== undefined
        ? { timeout_seconds: opts.timeoutSeconds }
        : {}),
    },
  });
  return { executionId: id, op: res.operation };
}

function findCallback(client: TestableClient, executionId: string): Operation {
  const op = client
    .getOperations(executionId)
    .find((o) => o.name === "approval");
  if (!op) throw new Error("callback operation not found");
  return op;
}

describe.each(harnesses)("$name deadline mirror", ({ make }) => {
  it("callback with a timeout deadline lazily expires at checkout, inclusive boundary, idempotent, no completed_at", async () => {
    const clock = new MockClock();
    const client = make(clock);
    const { executionId } = await setupPendingCallback(client, {
      timeoutSeconds: 60,
    });

    // Exactly at the deadline: inclusive boundary counts as expired.
    clock.advance(60_000);

    await client.checkout(executionId);
    let op = findCallback(client, executionId);
    expect(op.status).toBe("expired");
    expect(op.completed_at).toBeUndefined();

    await client.checkout(executionId);
    op = findCallback(client, executionId);
    expect(op.status).toBe("expired");
  });

  it("late delivery to a callback with a timeout deadline journals the expiry; the decision does not flip", async () => {
    const clock = new MockClock();
    const client = make(clock);
    const { executionId, op } = await setupPendingCallback(client, {
      timeoutSeconds: 60,
    });

    clock.advance(60_000);

    await expect(
      client.callback(op.callback_token!, { x: 1 }),
    ).rejects.toBeInstanceOf(CallbackExpiredError);

    // The decision fields are the invariant: status stays expired and no
    // completed_at appears. Whether the late payload gets journaled
    // out-of-band is an open follow-up — it must never feed the decision.
    const after = findCallback(client, executionId);
    expect(after.status).toBe("expired");
    expect(after.completed_at).toBeUndefined();
  });

  it("delivery to an already-expired row throws CallbackExpiredError, not CallbackConflictError", async () => {
    const clock = new MockClock();
    const client = make(clock);
    const { executionId, op } = await setupPendingCallback(client, {
      timeoutSeconds: 60,
    });

    clock.advance(60_000);
    await client.checkout(executionId); // lazy expiry journals the verdict

    await expect(
      client.callback(op.callback_token!, { x: 1 }),
    ).rejects.toBeInstanceOf(CallbackExpiredError);
    expect(findCallback(client, executionId).status).toBe("expired");
  });

  it("checkpoint stamps expires_at from the storage clock and echoes timeout_seconds", async () => {
    const clock = new MockClock();
    const client = make(clock);
    const { op } = await setupPendingCallback(client, { timeoutSeconds: 60 });

    expect(op.timeout_seconds).toBe(60);
    expect(op.expires_at).toBe(new Date(clock.now() + 60_000).toISOString());
  });

  it("no-timeout callback never expires and accepts delivery past DEFAULT_SECONDS", async () => {
    const clock = new MockClock();
    const client = make(clock);
    const { executionId, op } = await setupPendingCallback(client);

    // No timeout: no deadline is synthesized, so the row has no expires_at and
    // must stay pending indefinitely rather than expiring after DEFAULT_SECONDS.
    expect(op.timeout_seconds).toBeNull();
    expect(op.expires_at).toBeUndefined();

    clock.advance(31 * 24 * 60 * 60 * 1000); // past DEFAULT_SECONDS (30d)
    await client.checkout(executionId);
    expect(findCallback(client, executionId).status).toBe("pending");

    const response = await client.callback(op.callback_token!, { ok: true });
    expect(response).toEqual({ ok: true });
    expect(findCallback(client, executionId).status).toBe("completed");
  });

  it("re-checkpoint cannot move the deadline", async () => {
    const clock = new MockClock();
    const client = make(clock);
    const { executionId, op } = await setupPendingCallback(client, {
      timeoutSeconds: 60,
    });
    const originalExpiresAt = op.expires_at;

    clock.advance(10_000);
    await client.checkpoint(executionId, {
      lease_token: "test-lease",
      operation: {
        name: "approval",
        type: "callback",
        status: "pending",
        timeout_seconds: 3600,
      },
    });

    const after = findCallback(client, executionId);
    expect(after.timeout_seconds).toBe(60);
    expect(after.expires_at).toBe(originalExpiresAt);
  });

  it("re-checkpoint cannot un-decide a delivered callback", async () => {
    const clock = new MockClock();
    const client = make(clock);
    const { executionId, op } = await setupPendingCallback(client, {
      timeoutSeconds: 60,
    });

    await client.callback(op.callback_token!, { ok: true });
    await client.checkpoint(executionId, {
      lease_token: "test-lease",
      operation: {
        name: "approval",
        type: "callback",
        status: "pending",
        timeout_seconds: 60,
      },
    });

    const stillCompleted = findCallback(client, executionId);
    expect(stillCompleted.status).toBe("completed");
    expect(stillCompleted.payload).toEqual({ ok: true });
  });

  it("re-checkpoint cannot reopen an expired callback", async () => {
    const clock = new MockClock();
    const client = make(clock);
    const { executionId } = await setupPendingCallback(client, {
      timeoutSeconds: 60,
    });

    clock.advance(60_000);
    await client.checkout(executionId);
    expect(findCallback(client, executionId).status).toBe("expired");

    await client.checkpoint(executionId, {
      lease_token: "test-lease",
      operation: {
        name: "approval",
        type: "callback",
        status: "pending",
        timeout_seconds: 60,
      },
    });
    expect(findCallback(client, executionId).status).toBe("expired");
  });

  it("create stamps wire_version: SDK max by default, overridable for legacy simulation", async () => {
    const clock = new MockClock();

    const current = make(clock);
    const { id: currentId } = await current.create({
      name: "cb-exec",
      input: {},
    });
    expect(current.getExecution(currentId)?.wire_version).toBe(
      SDK_WIRE_VERSION_MAX,
    );

    const legacy = make(clock, 0);
    const { id: legacyId } = await legacy.create({
      name: "cb-exec",
      input: {},
    });
    expect(legacy.getExecution(legacyId)?.wire_version).toBe(0);
  });
});
