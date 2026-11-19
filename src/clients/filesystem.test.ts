/**
 * FilesystemClient coordination tests: verify the injected clock controls
 * wait auto-completion at checkout, and that a shared clock with runTick
 * yields deterministic replay.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DurableContext } from "../context";
import { runTick, type DurableDefinition } from "../runner";
import { MockClock } from "../test-helpers/mock-clock";
import { CallbackExpiredError, DurableValidationError } from "../errors";
import { FilesystemClient } from "./filesystem";

function defineDurable<TInput, TOutput>(
  name: string,
  run: (ctx: DurableContext, input: TInput) => Promise<TOutput>,
): DurableDefinition<TInput, TOutput> {
  return { name, run };
}

describe("FilesystemClient inbox ensure", () => {
  let baseDir: string;

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "zapier-durable-fs-"));
  });

  afterEach(() => {
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  it("creates distinct stable operation IDs for malformed legacy executions without changing stored IDs", async () => {
    const client = new FilesystemClient({ baseDir });
    const executionId = "0195c52e-f105-7abc-9234-56789abcd";
    const checkpoint = (adapter: FilesystemClient, id: string, name: string) =>
      adapter.checkpoint(id, {
        lease_token: "lease",
        operation: { name, type: "step", status: "completed" },
      });
    const first = await checkpoint(client, executionId, "first");
    const second = await checkpoint(client, executionId, "second");
    const otherExecution = await checkpoint(
      client,
      "0195c52e-f105-7abc-9234-56789abce",
      "first",
    );
    expect(first.operation.id).not.toBe(second.operation.id);
    expect(first.operation.id).not.toBe(otherExecution.operation.id);
    const restarted = new FilesystemClient({ baseDir });
    const retry = await checkpoint(restarted, executionId, "first");
    expect(retry.operation.id).toBe(first.operation.id);
    const emptyDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "zapier-durable-fresh-"),
    );
    try {
      const fresh = await checkpoint(
        new FilesystemClient({ baseDir: emptyDir }),
        executionId,
        "first",
      );
      expect(fresh.operation.id).toBe(first.operation.id);
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  it("returns the existing execution after the client restarts", async () => {
    const request = {
      name: "reply",
      input: { text: "hello" },
      inbox: "slack-replies",
      idempotency_key: "message-1",
    };

    const first = await new FilesystemClient({ baseDir }).create(request);
    const second = await new FilesystemClient({ baseDir }).create(request);

    expect(second).toMatchObject({
      id: first.id,
      inbox: "slack-replies",
      idempotency_key: "message-1",
    });
  });
});

describe("FilesystemClient wait time gating", () => {
  let baseDir: string;

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "zapier-durable-fs-"));
  });

  afterEach(() => {
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  it("wait auto-completes on subsequent checkout after clock advance", async () => {
    // Mirrors the MemoryClient coordination test in runner.test.ts. A single
    // MockClock is shared with runTick (which writes resume_at via ctx.wait)
    // and the FilesystemClient (which evaluates resume_at at checkout).
    const clock = new MockClock();
    const client = new FilesystemClient({ baseDir, clock });

    const durable = defineDurable("wait-coordinated", async (ctx) => {
      await ctx.wait("pause", 60);
      return "done";
    });

    const result1 = await runTick(durable, { client, input: {}, clock });
    expect(result1.done).toBe(false);

    const execId = result1.executionId;

    const result2 = await runTick(durable, {
      client,
      executionId: execId,
      input: {},
      clock,
    });
    expect(result2.done).toBe(false);

    clock.advance(61_000);

    const result3 = await runTick(durable, {
      client,
      executionId: execId,
      input: {},
      clock,
    });
    expect(result3.done).toBe(true);
    expect(result3.result).toBe("done");

    const ops = client.getOperations(execId!);
    const waitOp = ops.find((op) => op.name === "pause");
    expect(waitOp?.status).toBe("completed");
  });
});

describe("FilesystemClient callback time gating", () => {
  let baseDir: string;

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "zapier-durable-fs-"));
  });

  afterEach(() => {
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  it("callback delivery succeeds when mock clock has not advanced past expires_at", async () => {
    const clock = new MockClock();
    const client = new FilesystemClient({ baseDir, clock });

    const durable = defineDurable("cb-not-expired", async (ctx) => {
      const [promise] = await ctx.createCallback({
        name: "approval",
        timeoutSeconds: 60,
      });
      return { payload: await promise };
    });

    const result1 = await runTick(durable, { client, input: {}, clock });
    expect(result1.done).toBe(false);

    const execId = result1.executionId!;
    const cbOp = client
      .getOperations(execId)
      .find((op) => op.name === "approval");

    const response = await client.callback(cbOp!.callback_token!, {
      approved: true,
    });
    expect(response).toEqual({ ok: true });

    const result2 = await runTick(durable, {
      client,
      executionId: execId,
      input: {},
      clock,
    });
    expect(result2.done).toBe(true);
    // timeoutSeconds call sites resolve a CallbackResult; `at` is the
    // journaled completed_at (delivery happened at the clock anchor).
    expect(result2.result).toEqual({
      payload: {
        status: "delivered",
        value: { approved: true },
        at: new Date(clock.now()).toISOString(),
      },
    });
  });

  it("callback delivery returns expired after mock clock advances past expires_at", async () => {
    const clock = new MockClock();
    const client = new FilesystemClient({ baseDir, clock });

    const durable = defineDurable("cb-expires", async (ctx) => {
      const [promise] = await ctx.createCallback({
        name: "approval",
        timeoutSeconds: 60,
      });
      return await promise;
    });

    const result = await runTick(durable, { client, input: {}, clock });
    expect(result.done).toBe(false);

    const cbOp = client
      .getOperations(result.executionId!)
      .find((op) => op.name === "approval");

    clock.advance(61_000);

    await expect(
      client.callback(cbOp!.callback_token!, { approved: true }),
    ).rejects.toBeInstanceOf(CallbackExpiredError);
  });
});

describe("FilesystemClient storage paths", () => {
  let root: string;
  let baseDir: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "zapier-durable-paths-"));
    baseDir = path.join(root, "store");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("refuses an execution ID that is not a plain file name and changes nothing outside its folder", async () => {
    const client = new FilesystemClient({ baseDir });
    fs.mkdirSync(path.join(root, "outside"));

    for (const executionId of ["../../outside", "nested/id", "..", ""]) {
      await expect(
        client.checkpoint(executionId, {
          lease_token: "lease",
          operation: { name: "step", type: "step", status: "completed" },
        }),
      ).rejects.toThrow(DurableValidationError);
      expect(() => client.deleteExecution(executionId)).toThrow(
        DurableValidationError,
      );
    }

    expect(fs.readdirSync(root).sort()).toEqual(["outside", "store"]);
    expect(fs.readdirSync(path.join(root, "outside"))).toEqual([]);
    expect(fs.readdirSync(path.join(baseDir, "executions"))).toEqual([]);
  });

  it("refuses a callback token that is not a plain file name", async () => {
    const client = new FilesystemClient({ baseDir });
    fs.writeFileSync(
      path.join(root, "planted.json"),
      JSON.stringify({ executionId: "planted", name: "approval" }),
    );

    await expect(
      client.callback("../../planted", { approved: true }),
    ).rejects.toThrow(DurableValidationError);
  });
});
