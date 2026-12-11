/**
 * Integration tests for the Durable SDK.
 */

import {
  describe,
  it,
  expect,
  expectTypeOf,
  vi,
  beforeEach,
  afterEach,
} from "vitest";
import { z } from "zod";
import { MemoryClient } from "./clients/memory";
import { createClient, configureDurable, resetConfig } from "./config";
import type {
  CallbackOptions,
  CallbackResult,
  DurableContext,
} from "./context";
import { runTick, type DurableDefinition } from "./runner";
import { MockClock } from "./test-helpers/mock-clock";
import type {
  DurableClient,
  Execution,
  Operation,
  PresignedBlock,
} from "./types";
import crypto from "node:crypto";
import { inspect } from "node:util";
import {
  CallbackConflictError,
  CallbackExpiredError,
  DeferredReadUnavailableError,
  DuplicateNameError,
  LeaseConflictError,
  NestedStepError,
  SuspendInsideStepError,
  OperationTypeMismatchError,
  ReservedOperationNameError,
  RequestOutcomeUnknownError,
  ResultCorruptError,
  ResultNotFoundError,
  WireVersionMismatchError,
} from "./errors";
import { DeterminismViolation } from "./guard";

// Helper to create a simple durable definition
function defineDurable<TInput, TOutput>(
  name: string,
  run: (ctx: DurableContext, input: TInput) => Promise<TOutput>,
): DurableDefinition<TInput, TOutput> {
  return { name, run };
}

describe("Pull-mode lease adoption", () => {
  it("passes a leased inbox token into checkout", async () => {
    const client = new MemoryClient();
    const durable = defineDurable("leased", async () => "done");
    const created = await client.create({ name: "leased", input: {} });
    const checkout = vi.spyOn(client, "checkout");

    await runTick(durable, {
      client,
      executionId: created.id,
      leaseToken: "batch-lease",
    });

    expect(checkout).toHaveBeenCalledWith(created.id, {
      lease_token: "batch-lease",
    });
  });
});

describe("Basic Operations", () => {
  it("simple step completes", async () => {
    const client = new MemoryClient();
    const durable = defineDurable("simple", async (ctx) => {
      return await ctx.step("fetch", async () => 42);
    });

    const result = await runTick(durable, { client, input: {} });

    expect(result.done).toBe(true);
    expect(result.result).toBe(42);
  });

  it("sequential steps", async () => {
    const client = new MemoryClient();
    const durable = defineDurable("sequential", async (ctx) => {
      const a = await ctx.step("step-a", async () => 10);
      const b = await ctx.step("step-b", async () => a * 2);
      const c = await ctx.step("step-c", async () => b + 5);
      return c;
    });

    const result = await runTick(durable, { client, input: {} });

    expect(result.done).toBe(true);
    expect(result.result).toBe(25);
  });

  it("parallel steps with Promise.all", async () => {
    const client = new MemoryClient();
    const callOrder: string[] = [];

    const durable = defineDurable("parallel", async (ctx) => {
      const [a, b, c] = await Promise.all([
        ctx.step("step-a", async () => {
          callOrder.push("a");
          return 1;
        }),
        ctx.step("step-b", async () => {
          callOrder.push("b");
          return 2;
        }),
        ctx.step("step-c", async () => {
          callOrder.push("c");
          return 3;
        }),
      ]);
      return a + b + c;
    });

    const result = await runTick(durable, { client, input: {} });

    expect(result.done).toBe(true);
    expect(result.result).toBe(6);
    expect(callOrder.length).toBe(3);
  });

  it("step replay", async () => {
    const client = new MemoryClient();
    let stepCallCount = 0;

    const durable = defineDurable("replay-test", async (ctx) => {
      return await ctx.step("expensive", async () => {
        stepCallCount++;
        return "computed";
      });
    });

    // First run
    const result1 = await runTick(durable, { client, input: {} });
    expect(result1.done).toBe(true);
    expect(stepCallCount).toBe(1);

    // Second run (replay)
    const result2 = await runTick(durable, {
      client,
      executionId: result1.executionId,
      input: {},
    });
    expect(result2.done).toBe(true);
    expect(stepCallCount).toBe(1); // Should NOT execute again
    expect(result2.result).toBe("computed");
  });

  it("wait suspends execution", async () => {
    const client = new MemoryClient();
    const durable = defineDurable("wait-test", async (ctx) => {
      await ctx.wait("pause", 60);
      return "done";
    });

    const result = await runTick(durable, { client, input: {} });

    expect(result.done).toBe(false);
    expect(result.result).toBeUndefined();
  });

  it("wait replay after completion", async () => {
    const client = new MemoryClient();
    const durable = defineDurable("wait-replay", async (ctx) => {
      await ctx.wait("pause", 60);
      return "after-wait";
    });

    // First run - suspends
    const result1 = await runTick(durable, { client, input: {} });
    expect(result1.done).toBe(false);

    // Simulate wait completion
    const ops = client.getOperations(result1.executionId!);
    const waitOp = ops.find((op) => op.name === "pause");
    if (waitOp) {
      waitOp.status = "completed";
    }

    // Second run - completes
    const result2 = await runTick(durable, {
      client,
      executionId: result1.executionId,
      input: {},
    });
    expect(result2.done).toBe(true);
    expect(result2.result).toBe("after-wait");
  });

  it("callback suspends execution", async () => {
    const client = new MemoryClient();
    let callbackUrl: string | undefined;

    const durable = defineDurable("callback-test", async (ctx) => {
      const [promise, url] = await ctx.createCallback("approval");
      callbackUrl = url;
      const payload = await promise;
      return { received: payload };
    });

    const result = await runTick(durable, { client, input: {} });

    expect(result.done).toBe(false);
    expect(callbackUrl).toBeDefined();
    expect(callbackUrl).toMatch(/\/callbacks\/[a-f0-9]{22}$/);
  });

  it("callback replay after delivery", async () => {
    const client = new MemoryClient();

    const durable = defineDurable("callback-replay", async (ctx) => {
      const [promise] = await ctx.createCallback("approval");
      const payload = await promise;
      return { received: payload };
    });

    // First run - suspends
    const result1 = await runTick(durable, { client, input: {} });
    expect(result1.done).toBe(false);

    // Simulate callback delivery
    const ops = client.getOperations(result1.executionId!);
    const callbackOp = ops.find((op) => op.name === "approval");
    if (callbackOp?.callback_token) {
      await client.deliverCallback(callbackOp.callback_token, {
        approved: true,
      });
    }

    // Second run - completes
    const result2 = await runTick(durable, {
      client,
      executionId: result1.executionId,
      input: {},
    });
    expect(result2.done).toBe(true);
    expect(
      (result2.result as { received: { approved: boolean } })?.received
        ?.approved,
    ).toBe(true);
  });
});

describe("ctx.wait in-process sleeping", () => {
  const TEST_MAX_WAIT_KEY = "ZAPIER_DURABLE_TEST_MAX_WAIT_SECONDS";
  const THRESHOLD_ENV_KEY = "ZAPIER_DURABLE_WAIT_INPROCESS_THRESHOLD_SECONDS";
  let savedTestMaxWait: string | undefined;
  let savedThresholdEnv: string | undefined;

  beforeEach(() => {
    // Neither env var may leak in from the ambient shell: TEST_MAX_WAIT
    // would silently cap a boundary-case wait down into the in-process
    // branch, and the threshold var would enable in-process waits in tests
    // that expect the disabled default.
    savedTestMaxWait = process.env[TEST_MAX_WAIT_KEY];
    savedThresholdEnv = process.env[THRESHOLD_ENV_KEY];
    delete process.env[TEST_MAX_WAIT_KEY];
    delete process.env[THRESHOLD_ENV_KEY];
    // getConfig() caches globalConfig; without this, a prior test's
    // configureDurable() call (or an earlier createClient() populating the
    // cache from a polluted env) would leak into a test that never calls
    // configureDurable itself, e.g. the disabled-by-default case.
    resetConfig();
  });

  afterEach(() => {
    if (savedTestMaxWait === undefined) delete process.env[TEST_MAX_WAIT_KEY];
    else process.env[TEST_MAX_WAIT_KEY] = savedTestMaxWait;
    if (savedThresholdEnv === undefined) delete process.env[THRESHOLD_ENV_KEY];
    else process.env[THRESHOLD_ENV_KEY] = savedThresholdEnv;
    resetConfig();
  });

  it("sub-threshold wait completes in one tick and journals it completed", async () => {
    configureDurable({ waitInProcessThresholdSeconds: 2 });
    const client = new MemoryClient();
    const callLog: string[] = [];
    const originalCheckpoint = client.checkpoint.bind(client);
    vi.spyOn(client, "checkpoint").mockImplementation(async (id, req) => {
      callLog.push(`checkpoint:${req.operation.name}:${req.operation.status}`);
      return originalCheckpoint(id, req);
    });

    const durable = defineDurable("wait-inprocess", async (ctx) => {
      await ctx.wait("nap", 1);
      return await ctx.step("after", async () => "done");
    });

    const before = Date.now();
    const result = await runTick(durable, { client, input: {} });
    const elapsed = Date.now() - before;

    expect(result.done).toBe(true);
    expect(result.result).toBe("done");
    expect(elapsed).toBeGreaterThanOrEqual(900); // real ~1s sleep happened

    const ops = client.getOperations(result.executionId!);
    const waitOp = ops.find((op) => op.name === "nap");
    expect(waitOp?.status).toBe("completed");
    expect(waitOp?.resume_at).toBeDefined();

    // Call time always takes the pending path now; only the completion is
    // deferred behind the real sleep.
    expect(
      callLog.filter((entry) => entry.startsWith("checkpoint:nap")),
    ).toEqual(["checkpoint:nap:pending", "checkpoint:nap:completed"]);
  }, 15_000);

  it("checkpoints pending immediately at call, completed only once the remaining sleep elapses", async () => {
    configureDurable({ waitInProcessThresholdSeconds: 2 });
    const client = new MemoryClient();
    const durable = defineDurable("wait-inprocess-timing", async (ctx) => {
      await ctx.wait("nap", 1);
      return "done";
    });

    // Stamp the offset at the moment each checkpoint call itself lands.
    const before = Date.now();
    const napCheckpoints: { offsetMs: number; status: string }[] = [];
    const original = client.checkpoint.bind(client);
    vi.spyOn(client, "checkpoint").mockImplementation(async (id, req) => {
      if (req.operation.name === "nap") {
        napCheckpoints.push({
          offsetMs: Date.now() - before,
          status: req.operation.status,
        });
      }
      return original(id, req);
    });

    await runTick(durable, { client, input: {} });

    expect(napCheckpoints).toHaveLength(2);
    expect(napCheckpoints[0].status).toBe("pending");
    expect(napCheckpoints[0].offsetMs).toBeLessThan(300);
    expect(napCheckpoints[1].status).toBe("completed");
    expect(napCheckpoints[1].offsetMs).toBeGreaterThanOrEqual(900);
  }, 15_000);

  it("stamps the completed wait's resume_at from the injected clock's pending checkpoint, not wall-clock time", async () => {
    configureDurable({ waitInProcessThresholdSeconds: 2 });
    const clock = new MockClock();
    const client = new MemoryClient({ clock });
    const durable = defineDurable("wait-inprocess-clock", async (ctx) => {
      await ctx.wait("nap", 1);
      return "done";
    });

    const result = await runTick(durable, { client, input: {}, clock });

    expect(result.done).toBe(true);
    const ops = client.getOperations(result.executionId!);
    const waitOp = ops.find((op) => op.name === "nap");
    // The mock clock never advances during the real 1s sleep. resume_at
    // carries the call-time pending checkpoint's server stamp: the mock
    // clock's fixed value plus the 1s duration, not the value it holds
    // when the completed checkpoint is later sent.
    expect(waitOp?.resume_at).toBe(new Date(clock.now() + 1000).toISOString());
  }, 15_000);

  it("remainder: absorbs based on time remaining at await, not the nominal duration", async () => {
    // Budget sits above the ~0.5s remainder left after the 1.5s step but
    // below the nominal 2s -- nominal-charging would have exceeded it and
    // suspended instead.
    configureDurable({
      waitInProcessThresholdSeconds: 2,
      waitInProcessBudgetSeconds: 1,
    });
    const client = new MemoryClient();
    const durable = defineDurable("wait-remainder", async (ctx) => {
      const p = ctx.wait("nap", 2);
      await ctx.step("busy", async () => {
        await new Promise((r) => setTimeout(r, 1500));
        return "busy-done";
      });
      await p;
      return "done";
    });

    const before = Date.now();
    const result = await runTick(durable, { client, input: {} });
    const elapsed = Date.now() - before;

    expect(result.done).toBe(true);
    expect(result.result).toBe("done");
    // ~1.5s step + ~0.5s remainder; nominal-charging would suspend instead
    // (never reaching 3.5s at all), so this also proves absorption happened.
    expect(elapsed).toBeGreaterThanOrEqual(1_800);
    expect(elapsed).toBeLessThan(3_000);

    const ops = client.getOperations(result.executionId!);
    expect(ops.find((op) => op.name === "nap")?.status).toBe("completed");
  }, 15_000);

  it("remaining <= 0 at await resolves near-instantly and still journals completed", async () => {
    configureDurable({ waitInProcessThresholdSeconds: 2 });
    const client = new MemoryClient();
    const durable = defineDurable("wait-remaining-elapsed", async (ctx) => {
      const p = ctx.wait("nap", 1);
      await ctx.step("busy", async () => {
        await new Promise((r) => setTimeout(r, 1500));
        return "busy-done";
      });
      await p;
      return "done";
    });

    const before = Date.now();
    const result = await runTick(durable, { client, input: {} });
    const elapsed = Date.now() - before;

    expect(result.done).toBe(true);
    expect(result.result).toBe("done");
    // The step alone takes ~1.5s; a full nominal 1s re-sleep on top would
    // push this to >=2.5s.
    expect(elapsed).toBeLessThan(2_200);

    const ops = client.getOperations(result.executionId!);
    expect(ops.find((op) => op.name === "nap")?.status).toBe("completed");
  }, 15_000);

  it("budget: two waits created together absorb sequentially even though nominal durations would exceed it", async () => {
    configureDurable({
      waitInProcessThresholdSeconds: 3,
      waitInProcessBudgetSeconds: 2,
    });
    const client = new MemoryClient();
    const durable = defineDurable("wait-budget-remainder", async (ctx) => {
      const p1 = ctx.wait("w1", 2);
      const p2 = ctx.wait("w2", 2);
      await p1;
      await p2;
      return "done";
    });

    const before = Date.now();
    const result = await runTick(durable, { client, input: {} });
    const elapsed = Date.now() - before;

    expect(result.done).toBe(true);
    expect(result.result).toBe("done");
    // Nominal durations sum to 4s, above the 2s budget. w1 absorbs its
    // full ~2s remainder; by the time w2 is awaited, its own remainder has
    // already burned down to ~0, so only ~2s of real sleep total is spent.
    expect(elapsed).toBeLessThan(2_800);

    const ops = client.getOperations(result.executionId!);
    expect(ops.find((op) => op.name === "w1")?.status).toBe("completed");
    expect(ops.find((op) => op.name === "w2")?.status).toBe("completed");
  }, 15_000);

  it("boundary: seconds === threshold sleeps in-process, threshold + 1 suspends", async () => {
    configureDurable({ waitInProcessThresholdSeconds: 1 });
    const client = new MemoryClient();

    const atThreshold = defineDurable("wait-at-threshold", async (ctx) => {
      await ctx.wait("nap", 1);
      return "done";
    });
    const resultAt = await runTick(atThreshold, { client, input: {} });
    expect(resultAt.done).toBe(true);
    expect(resultAt.result).toBe("done");

    const overThreshold = defineDurable("wait-over-threshold", async (ctx) => {
      await ctx.wait("nap", 2);
      return "done";
    });
    const resultOver = await runTick(overThreshold, {
      client,
      input: {},
    });
    expect(resultOver.done).toBe(false);
    const ops = client.getOperations(resultOver.executionId!);
    const waitOp = ops.find((op) => op.name === "nap");
    expect(waitOp?.status).toBe("pending");
    expect(waitOp?.resume_at).toBeDefined(); // server-stamped, same as today
  }, 15_000);

  it("threshold disabled by default keeps the existing suspend behavior", async () => {
    // No configureDurable call -- default waitInProcessThresholdSeconds is 0.
    const client = new MemoryClient();
    const durable = defineDurable("wait-default-disabled", async (ctx) => {
      await ctx.wait("nap", 1);
      return "done";
    });

    const result = await runTick(durable, { client, input: {} });

    expect(result.done).toBe(false);
    const ops = client.getOperations(result.executionId!);
    const waitOp = ops.find((op) => op.name === "nap");
    expect(waitOp?.status).toBe("pending");
  });

  it("budget: absorbs the first in-process wait and suspends once the per-tick budget is exhausted", async () => {
    configureDurable({
      waitInProcessThresholdSeconds: 2,
      waitInProcessBudgetSeconds: 2,
    });
    const client = new MemoryClient();
    const durable = defineDurable("wait-budget", async (ctx) => {
      await ctx.wait("nap-1", 2);
      await ctx.wait("nap-2", 2);
      return "done";
    });

    const result = await runTick(durable, { client, input: {} });

    expect(result.done).toBe(false);
    const ops = client.getOperations(result.executionId!);
    const nap1 = ops.find((op) => op.name === "nap-1");
    const nap2 = ops.find((op) => op.name === "nap-2");
    expect(nap1?.status).toBe("completed");
    expect(nap1?.resume_at).toBeDefined();
    expect(nap2?.status).toBe("pending"); // budget exhausted, fell back
  }, 15_000);

  it("replay: an in-process-completed wait resolves on a later tick without re-checkpointing", async () => {
    configureDurable({ waitInProcessThresholdSeconds: 2 });
    const client = new MemoryClient();
    const durable = defineDurable("wait-inprocess-replay", async (ctx) => {
      await ctx.wait("short", 1);
      await ctx.wait("long", 100);
      return "done";
    });

    const result1 = await runTick(durable, { client, input: {} });
    expect(result1.done).toBe(false);

    const ops = client.getOperations(result1.executionId!);
    expect(ops.find((op) => op.name === "short")?.status).toBe("completed");
    const longOp = ops.find((op) => op.name === "long");
    expect(longOp?.status).toBe("pending");
    longOp!.status = "completed"; // simulate the long wait elapsing

    const checkpoint = vi.spyOn(client, "checkpoint");
    const before = Date.now();
    const result2 = await runTick(durable, {
      client,
      executionId: result1.executionId,
      input: {},
    });
    const elapsed = Date.now() - before;

    expect(result2.done).toBe(true);
    expect(result2.result).toBe("done");
    // Replaying the completed "short" wait must not sleep again or
    // re-checkpoint it -- the tick should finish fast (well under the ~1s
    // it would take to sleep "short" again).
    expect(elapsed).toBeLessThan(1_000);
    expect(
      checkpoint.mock.calls.some(([, req]) => req.operation.name === "short"),
    ).toBe(false);
  }, 15_000);

  it("wait-inside-step still throws even with in-process threshold configured", async () => {
    configureDurable({ waitInProcessThresholdSeconds: 2 });
    const client = new MemoryClient();
    const durable = defineDurable("wait-in-step-inprocess", async (ctx) => {
      await ctx.step("outer", async () => {
        await ctx.wait("bad-wait", 1);
      });
      return "done";
    });

    const result = await runTick(durable, { client, input: {} });

    expect(result.done).toBe(true);
    expect(result.error).toBeInstanceOf(SuspendInsideStepError);
  });

  it("race consistency: original tick and replay resolve a wait/step race on the same branch", async () => {
    configureDurable({ waitInProcessThresholdSeconds: 2 });
    const client = new MemoryClient();
    const winners: Array<"wait" | "step"> = [];
    const callLog: string[] = [];
    const originalCheckpoint = client.checkpoint.bind(client);
    vi.spyOn(client, "checkpoint").mockImplementation(async (id, req) => {
      callLog.push(`checkpoint:${req.operation.name}:${req.operation.status}`);
      return originalCheckpoint(id, req);
    });

    const durable = defineDurable("wait-race-consistency", async (ctx) => {
      const winner = await Promise.race([
        ctx.wait("nap", 1).then((): "wait" => "wait"),
        ctx
          .step("slow", async () => {
            await new Promise((r) => setTimeout(r, 1500));
            return "slow-done";
          })
          .then((): "step" => "step"),
      ]);
      winners.push(winner);
      // Suspend so a second tick re-executes the race above from replay
      // instead of returning through the "completed" race branch.
      await ctx.wait("settle", 100);
      return "done";
    });

    const result1 = await runTick(durable, { client, input: {} });
    expect(result1.done).toBe(false);

    const opsAfterTick1 = client.getOperations(result1.executionId!);
    const napOp = opsAfterTick1.find((op) => op.name === "nap");
    expect(napOp?.status).toBe("completed");
    expect(napOp?.resume_at).toBeDefined();
    const slowOp = opsAfterTick1.find((op) => op.name === "slow");
    expect(slowOp?.status).toBe("completed");

    // Call time always journals pending first now; only the completion is
    // deferred behind the real sleep.
    expect(
      callLog.filter((entry) => entry.startsWith("checkpoint:nap")),
    ).toEqual(["checkpoint:nap:pending", "checkpoint:nap:completed"]);

    const result2 = await runTick(durable, {
      client,
      executionId: result1.executionId,
      input: {},
    });
    // "settle" is still pending (100s), so the replay tick suspends again.
    expect(result2.done).toBe(false);

    expect(winners).toHaveLength(2);
    expect(winners[0]).toBe(winners[1]);
    // The wait now resolves through dormancy, same as a replayed completed
    // wait, so the concurrently-ACTIVE step wins on both ticks.
    expect(winners[0]).toBe("step");
  }, 15_000);

  it("completed-checkpoint failure after a successful pending checkpoint does not poison the run", async () => {
    configureDurable({ waitInProcessThresholdSeconds: 2 });
    const client = new MemoryClient();
    const original = client.checkpoint.bind(client);
    vi.spyOn(client, "checkpoint").mockImplementation(async (id, req) => {
      if (
        req.operation.name === "nap" &&
        req.operation.status === "completed"
      ) {
        throw new Error("checkpoint failed");
      }
      return original(id, req);
    });

    let capturedCtx: DurableContext | undefined;
    const durable = defineDurable(
      "wait-inprocess-completed-checkpoint-failure",
      async (ctx) => {
        capturedCtx = ctx;
        await ctx.wait("nap", 1);
        // Proves the wait resolved and the workflow proceeded: it suspends
        // on a second, above-threshold wait instead of failing.
        await ctx.wait("settle", 100);
        return "unreachable";
      },
    );

    const before = Date.now();
    const result = await runTick(durable, { client, input: {} });
    const elapsed = Date.now() - before;

    expect(elapsed).toBeGreaterThanOrEqual(900);
    expect(elapsed).toBeLessThan(3_000);
    expect(result.done).toBe(false); // suspended waiting, not failed
    expect(result.error).toBeUndefined();
    expect(capturedCtx?.getCheckpointError()).toBeUndefined();

    // The completed checkpoint itself failed, so the journal still shows
    // "nap" pending -- the pending row's own wake covers durability, and a
    // replay would settle it there. Only the in-memory wait resolved.
    const ops = client.getOperations(result.executionId!);
    expect(ops.find((op) => op.name === "nap")?.status).toBe("pending");
    expect(ops.find((op) => op.name === "settle")?.status).toBe("pending");
  }, 15_000);

  it("unawaited wait: journals pending at call, never completes, no lingering timer", async () => {
    configureDurable({ waitInProcessThresholdSeconds: 2 });
    const client = new MemoryClient();
    const callLog: string[] = [];
    const originalCheckpoint = client.checkpoint.bind(client);
    const originalRelease = client.release.bind(client);
    vi.spyOn(client, "checkpoint").mockImplementation(async (id, req) => {
      callLog.push(`checkpoint:${req.operation.name}:${req.operation.status}`);
      return originalCheckpoint(id, req);
    });
    vi.spyOn(client, "release").mockImplementation(async (id, req) => {
      callLog.push(`release:${req.status}`);
      return originalRelease(id, req);
    });

    const durable = defineDurable("wait-inprocess-unawaited", async (ctx) => {
      void ctx.wait("bg", 1); // deliberately not awaited
      return "done";
    });

    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandledRejection);

    try {
      const result = await runTick(durable, { client, input: {} });
      expect(result.done).toBe(true);
      expect(result.result).toBe("done");

      // A never-awaited wait's onAwaited hook never fires, so no sleep was
      // ever scheduled. Give a window past "bg"'s nominal 1s to prove it.
      await new Promise((r) => setTimeout(r, 1200));
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
    }

    expect(unhandled).toHaveLength(0);
    expect(callLog).toEqual(["checkpoint:bg:pending", "release:completed"]);
    expect(callLog.some((entry) => entry === "checkpoint:bg:completed")).toBe(
      false,
    );
  }, 15_000);

  it("race loser: an abandoned in-process wait produces no post-release checkpoint", async () => {
    configureDurable({ waitInProcessThresholdSeconds: 3 });
    const client = new MemoryClient();
    const callLog: string[] = [];
    const originalCheckpoint = client.checkpoint.bind(client);
    const originalRelease = client.release.bind(client);
    vi.spyOn(client, "checkpoint").mockImplementation(async (id, req) => {
      callLog.push(`checkpoint:${req.operation.name}:${req.operation.status}`);
      return originalCheckpoint(id, req);
    });
    vi.spyOn(client, "release").mockImplementation(async (id, req) => {
      callLog.push(`release:${req.status}`);
      return originalRelease(id, req);
    });

    let capturedCtx: DurableContext | undefined;
    const durable = defineDurable("wait-race-loser", async (ctx) => {
      capturedCtx = ctx;
      await Promise.race([
        ctx.wait("nap", 2),
        ctx.step("fast", async () => "fast-done"),
      ]);
      return "done";
    });

    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandledRejection);

    try {
      const result = await runTick(durable, { client, input: {} });
      expect(result.done).toBe(true);
      expect(result.result).toBe("done");

      // The tick has already released "completed", marking the context
      // released. Let the abandoned "nap" absorption's real ~2s sleep run
      // well past its duration before asserting it never re-checkpoints.
      await new Promise((r) => setTimeout(r, 3_000));
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
    }

    expect(unhandled).toHaveLength(0);
    // "nap" lost the race, but Promise.race still awaits every candidate
    // internally, so onAwaited fired: it was journaled pending at call and
    // absorbed. Once its sleep completes, the tick is already released, so
    // it skips the completed checkpoint entirely -- the pending row already
    // covers the wait, and a post-release checkpoint could only fail
    // against the released lease.
    expect(callLog).toEqual([
      "checkpoint:nap:pending",
      "checkpoint:fast:completed",
      "release:completed",
    ]);
    expect(capturedCtx?.getCheckpointError()).toBeUndefined();

    // The release-aware branch skips registerReady, so it must complete
    // "nap" itself. Left uncompleted, it would stay WAITING in this tick's
    // tracker even after its sleep resolved.
    const trackerStats = (
      capturedCtx as unknown as { tracker: { stats: Record<string, number> } }
    ).tracker.stats;
    expect(trackerStats.waiting).toBe(0);
  }, 15_000);

  it("replay-pending eligible: a journaled pending wait absorbs on a later tick once its remainder is under threshold", async () => {
    // Tick 1: disabled, so "nap" suspends pending like any above-threshold
    // wait.
    configureDurable({ waitInProcessThresholdSeconds: 0 });
    const client = new MemoryClient();
    const durable = defineDurable("wait-replay-pending-absorb", async (ctx) => {
      await ctx.wait("nap", 1);
      return "done";
    });

    const result1 = await runTick(durable, { client, input: {} });
    expect(result1.done).toBe(false);
    const napAfterTick1 = client
      .getOperations(result1.executionId!)
      .find((op) => op.name === "nap");
    expect(napAfterTick1?.status).toBe("pending");
    expect(napAfterTick1?.resume_at).toBeDefined();

    // Tick 2: enabled with a threshold comfortably above the ~1s remainder
    // still on the journaled row. The replay-pending branch must run the
    // same await-time decision as a first encounter and absorb it.
    configureDurable({ waitInProcessThresholdSeconds: 3 });
    const before = Date.now();
    const result2 = await runTick(durable, {
      client,
      executionId: result1.executionId,
      input: {},
    });
    const elapsed = Date.now() - before;

    expect(result2.done).toBe(true);
    expect(result2.result).toBe("done");
    expect(elapsed).toBeLessThan(2_000);

    const napAfterTick2 = client
      .getOperations(result2.executionId!)
      .find((op) => op.name === "nap");
    expect(napAfterTick2?.status).toBe("completed");
  }, 15_000);

  it("resolves no earlier than the server-stamped resume_at, even when the pending checkpoint response is delayed", async () => {
    // Reproduces a delayed pending-checkpoint response: the server stamps
    // resume_at only once its reply lands, ~500ms after the call. A local
    // clock snapshot taken at call time would resolve the wait ~500ms too
    // early; the authoritative stamp must not.
    configureDurable({ waitInProcessThresholdSeconds: 2 });
    const client = new MemoryClient();
    const originalCheckpoint = client.checkpoint.bind(client);
    vi.spyOn(client, "checkpoint").mockImplementation(async (id, req) => {
      if (req.operation.name === "nap" && req.operation.status === "pending") {
        await new Promise((r) => setTimeout(r, 500));
      }
      return originalCheckpoint(id, req);
    });

    const durable = defineDurable("wait-authoritative-stamp", async (ctx) => {
      await ctx.wait("nap", 1);
      return "done";
    });

    const before = Date.now();
    const result = await runTick(durable, { client, input: {} });
    const elapsed = Date.now() - before;

    expect(result.done).toBe(true);
    expect(result.result).toBe("done");

    const waitOp = client
      .getOperations(result.executionId!)
      .find((op) => op.name === "nap");
    const resumeAtMs = new Date(waitOp!.resume_at!).getTime();

    // Total tick time reflects the authoritative deadline (~500ms latency +
    // ~1s remainder), not the nominal 1s a local snapshot would have used.
    expect(elapsed).toBeGreaterThanOrEqual(1_400);
    expect(elapsed).toBeLessThan(2_000);
    // The tick didn't finish before its own wait's stamped deadline (small
    // skew tolerance for clock/scheduling jitter).
    expect(before + elapsed).toBeGreaterThanOrEqual(resumeAtMs - 50);
  }, 15_000);

  it("pending checkpoint failure: no absorption, tick fails with the checkpoint error, no completed checkpoint attempted", async () => {
    configureDurable({ waitInProcessThresholdSeconds: 2 });
    const client = new MemoryClient();
    const callLog: string[] = [];
    vi.spyOn(client, "checkpoint").mockImplementation(async (_id, req) => {
      callLog.push(`checkpoint:${req.operation.name}:${req.operation.status}`);
      throw new Error("pending checkpoint failed");
    });

    const durable = defineDurable(
      "wait-pending-checkpoint-failure",
      async (ctx) => {
        await ctx.wait("nap", 1);
        return "unreachable";
      },
    );

    const result = await runTick(durable, { client, input: {} });

    // Matches the pre-existing "should complete tick with error when wait()
    // checkpoint fails" behavior: a failed pending checkpoint surfaces as a
    // failed release carrying the checkpoint error, not a plain suspend.
    expect(result.done).toBe(true);
    expect(result.error).toBeDefined();
    expect(result.error?.message).toContain("pending checkpoint failed");

    expect(callLog).toEqual(["checkpoint:nap:pending"]);
  }, 15_000);
});

describe("Invariants", () => {
  it("duplicate name throws", async () => {
    const client = new MemoryClient();
    const durable = defineDurable("duplicate", async (ctx) => {
      await ctx.step("same-name", async () => 1);
      await ctx.step("same-name", async () => 2);
      return "done";
    });

    const result = await runTick(durable, { client, input: {} });

    expect(result.done).toBe(true);
    expect(result.error).toBeInstanceOf(DuplicateNameError);
  });

  it("operation name with reserved internal prefix throws", async () => {
    const client = new MemoryClient();
    const durable = defineDurable("reserved-step", async (ctx) => {
      return await ctx.step("__zapier_internal__:foo", async () => 1);
    });

    const result = await runTick(durable, { client, input: {} });

    expect(result.done).toBe(true);
    expect(result.error).toBeInstanceOf(ReservedOperationNameError);
  });

  it("wait name with reserved internal prefix throws", async () => {
    const client = new MemoryClient();
    const durable = defineDurable("reserved-wait", async (ctx) => {
      await ctx.wait("__zapier_internal__:nap", 1);
      return "done";
    });

    const result = await runTick(durable, { client, input: {} });

    expect(result.done).toBe(true);
    expect(result.error).toBeInstanceOf(ReservedOperationNameError);
  });

  it("nested step throws", async () => {
    const client = new MemoryClient();
    const durable = defineDurable("nested", async (ctx) => {
      await ctx.step("outer", async () => {
        await ctx.step("inner", async () => "nested");
      });
      return "done";
    });

    const result = await runTick(durable, { client, input: {} });

    expect(result.done).toBe(true);
    expect(result.error).toBeInstanceOf(NestedStepError);
  });

  it("wait inside step throws", async () => {
    const client = new MemoryClient();
    const durable = defineDurable("wait-in-step", async (ctx) => {
      await ctx.step("outer", async () => {
        await ctx.wait("bad-wait", 10);
      });
      return "done";
    });

    const result = await runTick(durable, { client, input: {} });

    expect(result.done).toBe(true);
    expect(result.error).toBeInstanceOf(SuspendInsideStepError);
  });

  it("callback inside step throws", async () => {
    const client = new MemoryClient();
    const durable = defineDurable("callback-in-step", async (ctx) => {
      await ctx.step("outer", async () => {
        await ctx.createCallback({ name: "bad-callback" });
      });
      return "done";
    });

    const result = await runTick(durable, { client, input: {} });

    expect(result.done).toBe(true);
    expect(result.error).toBeInstanceOf(SuspendInsideStepError);
    expect(result.error?.message).toMatch(
      /Cannot call callback\("bad-callback"\)/,
    );
  });
});

describe("Type Mismatches", () => {
  it("step replayed as wait throws", async () => {
    const client = new MemoryClient();

    // First run: create a step
    const durable1 = defineDurable("mismatch-1", async (ctx) => {
      return await ctx.step("op", async () => "step-result");
    });
    const result1 = await runTick(durable1, { client, input: {} });
    expect(result1.done).toBe(true);

    // Second run: try to use same name as wait
    const durable2 = defineDurable("mismatch-1", async (ctx) => {
      await ctx.wait("op", 10);
      return "done";
    });
    const result2 = await runTick(durable2, {
      client,
      executionId: result1.executionId,
      input: {},
    });

    expect(result2.done).toBe(true);
    expect(result2.error).toBeInstanceOf(OperationTypeMismatchError);
  });

  it("wait replayed as callback throws", async () => {
    const client = new MemoryClient();

    // First run: create a wait
    const durable1 = defineDurable("mismatch-2", async (ctx) => {
      await ctx.wait("op", 10);
      return "done";
    });
    const result1 = await runTick(durable1, { client, input: {} });
    expect(result1.done).toBe(false);

    // Second run: try to use same name as callback
    const durable2 = defineDurable("mismatch-2", async (ctx) => {
      await ctx.createCallback({ name: "op" });
      return "done";
    });
    const result2 = await runTick(durable2, {
      client,
      executionId: result1.executionId,
      input: {},
    });

    expect(result2.done).toBe(true);
    expect(result2.error).toBeInstanceOf(OperationTypeMismatchError);
  });
});

describe("Determinism", () => {
  it("non-determinism OK inside step", async () => {
    const client = new MemoryClient();
    const durable = defineDurable("determinism-ok", async (ctx) => {
      return await ctx.step("random", async () => {
        return Math.floor(Math.random() * 100);
      });
    });

    const result = await runTick(durable, { client, input: {} });

    expect(result.done).toBe(true);
    expect(typeof result.result).toBe("number");
  });

  it("SDK internals are wrapped in runAllowed", async () => {
    const client = new MemoryClient();

    const durable = defineDurable("sdk-internals", async (ctx) => {
      const a = await ctx.step("step-1", async () => 42);
      const [cbPromise] = await ctx.createCallback({ name: "cb-1" });
      const waitPromise = ctx.wait("wait-1", 10);
      await Promise.all([cbPromise, waitPromise]);
      return a;
    });

    const result = await runTick(durable, { client, input: {} });

    expect(result.done).toBe(false);
    expect(result.error).toBeUndefined();

    const ops = client.getOperations(result.executionId!);
    expect(
      ops.some((op) => op.name === "step-1" && op.status === "completed"),
    ).toBe(true);
    expect(
      ops.some((op) => op.name === "cb-1" && op.callback_token !== undefined),
    ).toBe(true);
    expect(
      ops.some((op) => op.name === "wait-1" && op.resume_at !== undefined),
    ).toBe(true);
  });

  it("guard active after step completes", async () => {
    const client = new MemoryClient();
    const durable = defineDurable("guard-after-step", async (ctx) => {
      await ctx.step("s1", async () => "done");
      return Math.random();
    });

    const result = await runTick(durable, { client, input: {} });
    expect(result.error).toBeInstanceOf(DeterminismViolation);
  });

  it("guard active after multiple sequential steps", async () => {
    const client = new MemoryClient();
    const durable = defineDurable("guard-after-multi-step", async (ctx) => {
      await ctx.step("s1", async () => 1);
      await ctx.step("s2", async () => 2);
      await ctx.step("s3", async () => 3);
      return Date.now();
    });

    const result = await runTick(durable, { client, input: {} });
    expect(result.error).toBeInstanceOf(DeterminismViolation);
  });

  it("guard active after Promise.all steps", async () => {
    const client = new MemoryClient();
    const durable = defineDurable("guard-after-parallel", async (ctx) => {
      await Promise.all([
        ctx.step("s1", async () => 1),
        ctx.step("s2", async () => 2),
        ctx.step("s3", async () => 3),
      ]);
      return Math.random();
    });

    const result = await runTick(durable, { client, input: {} });
    expect(result.error).toBeInstanceOf(DeterminismViolation);
  });

  it("guard active after nested Promise.all", async () => {
    const client = new MemoryClient();
    const durable = defineDurable("guard-nested-parallel", async (ctx) => {
      await Promise.all([
        ctx.step("s1", async () => 1),
        Promise.all([
          ctx.step("s2", async () => 2),
          ctx.step("s3", async () => 3),
        ]),
      ]);
      return Date.now();
    });

    const result = await runTick(durable, { client, input: {} });
    expect(result.error).toBeInstanceOf(DeterminismViolation);
  });

  it("guard active after step replay", async () => {
    const client = new MemoryClient();
    const durable = defineDurable("guard-after-replay", async (ctx) => {
      await ctx.step("s1", async () => "cached");
      return Math.random();
    });

    // First run
    const result1 = await runTick(durable, { client, input: {} });
    expect(result1.error).toBeInstanceOf(DeterminismViolation);

    // Second run - replay
    const result2 = await runTick(durable, {
      client,
      executionId: result1.executionId,
      input: {},
    });
    expect(result2.error).toBeInstanceOf(DeterminismViolation);
  });

  it("guard active between steps", async () => {
    const client = new MemoryClient();

    const durable = defineDurable("guard-between", async (ctx) => {
      await ctx.step("s1", async () => 1);
      Math.random();
      await ctx.step("s2", async () => 2);
      return "done";
    });

    const result = await runTick(durable, { client, input: {} });
    expect(result.done).toBe(true);
    expect(result.error).toBeInstanceOf(DeterminismViolation);
  });

  it("guard active after createCallback", async () => {
    const client = new MemoryClient();
    const durable = defineDurable("guard-after-callback", async (ctx) => {
      await ctx.createCallback("cb");
      return Date.now();
    });

    const result = await runTick(durable, { client, input: {} });
    expect(result.error).toBeInstanceOf(DeterminismViolation);
  });

  it("guard active after mixed step + callback", async () => {
    const client = new MemoryClient();
    const durable = defineDurable("guard-mixed", async (ctx) => {
      await ctx.step("s1", async () => "step done");
      await ctx.createCallback("cb");
      await ctx.step("s2", async () => "step 2 done");
      return Math.random();
    });

    const result = await runTick(durable, { client, input: {} });
    expect(result.error).toBeInstanceOf(DeterminismViolation);
  });

  it("violation callback defeats sneaky try/catch", async () => {
    const client = new MemoryClient();
    let userCatchBlockRan = false;

    const durable = defineDurable("sneaky-user", async (ctx) => {
      await ctx.step("s1", async () => "setup");

      try {
        const x = Math.random();
        return x;
      } catch {
        userCatchBlockRan = true;
        return 0.5;
      }
    });

    const result = await runTick(durable, { client, input: {} });

    expect(userCatchBlockRan).toBe(true);
    expect(result.done).toBe(true);
    expect(result.error).toBeInstanceOf(DeterminismViolation);
    expect(result.result).toBeUndefined();
  });

  it("global guards catch non-determinism in user code", async () => {
    const client = new MemoryClient();
    const durable = defineDurable("bad-user-code", async () => {
      const timestamp = Date.now();
      return timestamp;
    });

    const result = await runTick(durable, { client, input: {} });

    expect(result.done).toBe(true);
    expect(result.error).toBeInstanceOf(DeterminismViolation);
    expect(result.error?.message).toContain("Move this call into a step");
  });

  it("non-determinism allowed inside steps", async () => {
    const client = new MemoryClient();
    const durable = defineDurable("good-user-code", async (ctx) => {
      const timestamp = await ctx.step("get-time", async () => {
        return Date.now();
      });
      return timestamp;
    });

    const result = await runTick(durable, { client, input: {} });

    expect(result.done).toBe(true);
    expect(typeof result.result).toBe("number");
    expect(result.error).toBeUndefined();
  });

  it("DeterminismViolation is not retried", async () => {
    const client = new MemoryClient();

    const durable = defineDurable("determinism-in-step", async (ctx) => {
      return await ctx.step("throws-violation", async () => {
        throw new DeterminismViolation("simulated");
      });
    });

    const result = await runTick(durable, { client, input: {} });

    expect(result.done).toBe(true);
    expect(result.error).toBeInstanceOf(DeterminismViolation);

    const ops = client.getOperations(result.executionId!);
    const stepOp = ops.find((op) => op.name === "throws-violation");
    expect(
      stepOp === undefined ||
        stepOp.retry_count === undefined ||
        stepOp.retry_count === 0,
    ).toBe(true);
  });
});

describe("Retry Scheduling", () => {
  it("failed step sets next_retry_at", async () => {
    const client = new MemoryClient();
    let attempt = 0;

    const durable = defineDurable("retry-schedule", async (ctx) => {
      return await ctx.step("flaky", async () => {
        attempt++;
        if (attempt < 2) {
          throw new Error("Temporary failure");
        }
        return "success";
      });
    });

    const result1 = await runTick(durable, { client, input: {} });
    expect(result1.done).toBe(false);

    const ops = client.getOperations(result1.executionId!);
    const flakyOp = ops.find((op) => op.name === "flaky");
    expect(flakyOp).toBeDefined();
    expect(flakyOp!.status).toBe("failed");
    expect(flakyOp!.next_retry_at).toBeDefined();
    expect(flakyOp!.retry_count).toBe(1);

    const retryAt = new Date(flakyOp!.next_retry_at!);
    expect(retryAt.getTime()).toBeGreaterThan(Date.now() - 1000);
  });

  it("surfaces a retrying step's full error on the waiting return", async () => {
    const client = new MemoryClient();

    const durable = defineDurable("retry-surface", async (ctx) => {
      return await ctx.step({
        name: "flaky",
        maxAttempts: 3,
        run: async () => {
          const err = new Error("rate limited by partner") as Error & {
            statusCode?: number;
          };
          err.statusCode = 429;
          throw err;
        },
      });
    });

    const result = await runTick(durable, { client, input: {} });

    expect(result.done).toBe(false);
    expect(result.retrying).toHaveLength(1);
    const [entry] = result.retrying!;
    expect(entry.name).toBe("flaky");
    expect(entry.attempt).toBe(1);
    expect(entry.nextRetryAt).toBeDefined();

    // The full serialized chain rides along, not just name/message: the
    // underlying message, the step's own statusCode, and a stack all survive.
    const err = entry.error as {
      message?: unknown;
      statusCode?: unknown;
      stack?: unknown;
    };
    expect(err.message).toBe("rate limited by partner");
    expect(err.statusCode).toBe(429);
    expect(typeof err.stack).toBe("string");
  });

  it("does not set retrying on a suspend with no step failure", async () => {
    const client = new MemoryClient();

    const durable = defineDurable("wait-no-retry", async (ctx) => {
      await ctx.wait("pause", 60);
      return "done";
    });

    const result = await runTick(durable, { client, input: {} });

    expect(result.done).toBe(false);
    expect(result.retrying).toBeUndefined();
  });

  it("step with future next_retry_at suspends without executing", async () => {
    const client = new MemoryClient();
    let executionCount = 0;

    const durable = defineDurable("retry-time-gate", async (ctx) => {
      return await ctx.step("gated-step", async () => {
        executionCount++;
        return "success";
      });
    });

    // Create execution with pre-set failed operation
    const { id: execId } = await client.create({
      name: "retry-time-gate",
      input: {},
    });
    await client.checkpoint(execId, {
      lease_token: "test",
      operation: {
        name: "gated-step",
        type: "step",
        status: "failed",
        error: { message: "temporary failure" },
        retry_count: 1,
        max_attempts: 5,
        next_retry_at: new Date(Date.now() + 60000).toISOString(),
      },
    });

    const result = await runTick(durable, {
      client,
      executionId: execId,
      input: {},
    });

    expect(result.done).toBe(false);
    expect(executionCount).toBe(0);
  });

  // Regression: the step's catch block used to call
  // tracker.pause(name) BEFORE awaiting the checkpoint HTTP call, which let
  // dormancy fire and the runner call release() before the checkpoint
  // landed. In production this surfaced as "Checkpoint failed: lease
  // invalid or expired" warnings, and the failure checkpoint never
  // recorded, so retry_count never advanced. This test uses a slow client
  // (checkpoint > settleDelayMs) to ensure the operation is still
  // recorded with the correct retry_count after the catch path runs.
  it("failed step records operation even when checkpoint is slower than settleDelayMs", async () => {
    const inner = new MemoryClient();
    const checkpointDelayMs = 50;
    const slowClient: DurableClient = {
      create: inner.create.bind(inner),
      checkout: inner.checkout.bind(inner),
      callback: inner.callback.bind(inner),
      release: inner.release.bind(inner),
      callbackBaseUrl: inner.callbackBaseUrl,
      async checkpoint(executionId, req) {
        await new Promise((r) => setTimeout(r, checkpointDelayMs));
        return inner.checkpoint(executionId, req);
      },
    };

    const durable = defineDurable("retry-checkpoint-race", async (ctx) => {
      return await ctx.step("flaky", async () => {
        throw new Error("Temporary failure");
      });
    });

    const result = await runTick(durable, {
      client: slowClient,
      input: {},
      settleDelayMs: 10,
    });

    expect(result.done).toBe(false);

    const ops = inner.getOperations(result.executionId!);
    const flakyOp = ops.find((op) => op.name === "flaky");
    expect(flakyOp).toBeDefined();
    expect(flakyOp!.status).toBe("failed");
    expect(flakyOp!.retry_count).toBe(1);
    expect(flakyOp!.next_retry_at).toBeDefined();
  });
});

// Shaped like the error @zapier/zapier-sdk throws for an expired connection:
// the structured code, not the message, is what the classifier reads.
function staleAuthError(): Error {
  return Object.assign(new Error("Your connection has expired."), {
    errors: [{ code: "authentication_error", title: "Authentication Error" }],
  });
}

const throwStaleAuth = async (): Promise<never> => {
  throw staleAuthError();
};

function revokedAuthAccessError({
  code,
  statusCode,
}: {
  code: string;
  statusCode?: number;
}): Error {
  return Object.assign(new Error("Auth access disallowed."), {
    errors: [
      {
        code: code,
        title: null,
        detail: "Auth access disallowed.",
        statusCode,
      },
    ],
  });
}

function overTaskLimitError(): Error {
  return Object.assign(
    new Error("Task limits for this account have been reached."),
    {
      statusCode: 402,
      errors: [{ code: "insufficient_tasks", title: "Insufficient Tasks" }],
    },
  );
}

const throwOverTaskLimit = async (): Promise<never> => {
  throw overTaskLimitError();
};

function restrictedAppError(): Error {
  return Object.assign(new Error("This app is restricted for your account."), {
    errors: [
      {
        code: "restricted_app",
        title: "Restricted App",
        detail: "This app is restricted for your account.",
      },
    ],
  });
}

const throwRestrictedApp = async (): Promise<never> => {
  throw restrictedAppError();
};

function bannedActionError(): Error {
  return Object.assign(new Error("Unable to execute restricted action."), {
    errors: [
      {
        code: "banned_app_action",
        title: "Banned App Action",
        detail: "Unable to execute restricted action.",
      },
    ],
  });
}

const throwBannedAction = async (): Promise<never> => {
  throw bannedActionError();
};

// Runs a durable with a single step for one tick and hands back what went
// over the wire. The local clients drop error_metadata when materializing an
// Operation, the same way they ignore run_state — so these tests read the
// checkpoint and release requests rather than the journal.
async function tickOneStep({
  name,
  maxAttempts,
  run,
}: {
  name: string;
  maxAttempts: number;
  run: () => Promise<unknown>;
}) {
  const client = new MemoryClient();
  const checkpointSpy = vi.spyOn(client, "checkpoint");
  const releaseSpy = vi.spyOn(client, "release");
  const durable = defineDurable(name, async (ctx) =>
    ctx.step({ name: "call-partner", maxAttempts, run }),
  );
  await runTick(durable, { client, input: {} });
  return {
    checkpointFor: (status: string) =>
      checkpointSpy.mock.calls.find(
        ([, req]) => req.operation.status === status,
      )![1].operation,
    release: releaseSpy.mock.calls[0]![1],
  };
}

describe("Path A holds", () => {
  it("retries as usual and attaches the directive to the waiting release", async () => {
    const { checkpointFor, release } = await tickOneStep({
      name: "hold-path-a",
      maxAttempts: 3,
      run: throwStaleAuth,
    });

    // The retry machinery is untouched: an ordinary in-backoff failed step.
    const failed = checkpointFor("failed");
    expect(failed.retry_count).toBe(1);
    expect(failed.next_retry_at).toBeDefined();
    expect(failed.error_metadata).toEqual({ cause: "stale_authentication" });

    expect(release).toMatchObject({
      status: "waiting",
      run_state: { status: "held", reason: "stale_authentication" },
    });
    // This fixture carries no connectionId, so no detail.
    expect(release.run_state).not.toHaveProperty("detail");
  });

  it("sends the connection id as the hold detail when the error carries one", async () => {
    const { release } = await tickOneStep({
      name: "hold-path-a-detail",
      maxAttempts: 3,
      run: async (): Promise<never> => {
        throw Object.assign(staleAuthError(), { connectionId: "777" });
      },
    });

    expect(release.run_state).toMatchObject({
      status: "held",
      reason: "stale_authentication",
      detail: "777",
    });
  });

  it("sends the action key as the hold detail for a banned action", async () => {
    const { release } = await tickOneStep({
      name: "hold-banned-action-detail",
      maxAttempts: 3,
      run: async (): Promise<never> => {
        throw Object.assign(bannedActionError(), { actionKey: "send_message" });
      },
    });

    expect(release.run_state).toMatchObject({
      status: "held",
      reason: "banned_app_action",
      detail: "send_message",
    });
  });

  it.each([
    {
      source: "invoke",
      error: revokedAuthAccessError({ code: "authentication_access_error" }),
      expected: { cause: "authentication_revoked" },
    },
    {
      source: "relay",
      error: revokedAuthAccessError({
        code: "AUTH_TEMPLATE_NOT_FOUND",
        statusCode: 404,
      }),
      expected: { cause: "authentication_revoked" },
    },
  ])(
    "hold a revoked auth access failure from $source",
    async ({ source, error, expected }) => {
      const { checkpointFor, release } = await tickOneStep({
        name: `hold-revoked-auth-access-${source}`,
        maxAttempts: 3,
        run: async () => {
          throw error;
        },
      });
      const failed = checkpointFor("failed");
      expect(failed.retry_count).toBe(1);
      expect(failed.next_retry_at).toBeDefined();
      expect(failed.error_metadata).toEqual(expected);

      expect(release).toMatchObject({
        status: "waiting",
        run_state: { status: "held", reason: "authentication_revoked" },
      });
    },
  );

  it("holds a stale authentication from relay", async () => {
    const { checkpointFor, release } = await tickOneStep({
      name: "hold-stale-auth-relay",
      maxAttempts: 3,
      run: async (): Promise<never> => {
        throw Object.assign(new Error("could not refresh auth"), {
          statusCode: 401,
          errors: [
            {
              status: 401,
              code: "REFRESH_AUTH_FAILED",
              title: "Proxy API Error",
              detail: "Could not refresh auth.",
            },
          ],
        });
      },
    });

    const failed = checkpointFor("failed");
    expect(failed.retry_count).toBe(1);
    expect(failed.next_retry_at).toBeDefined();
    expect(failed.error_metadata).toEqual({
      cause: "stale_authentication",
      statusCode: 401,
    });

    expect(release).toMatchObject({
      status: "waiting",
      run_state: { status: "held", reason: "stale_authentication" },
    });
  });

  it.each([
    { source: "sdkapi", run: throwOverTaskLimit },
    {
      source: "relay",
      run: async (): Promise<never> => {
        throw Object.assign(
          new Error("Task limits for this account have been reached."),
          {
            statusCode: 402,
            errors: [
              { code: "ACCOUNT_TASKS_EXHAUSTED", title: "Insufficient Tasks" },
            ],
          },
        );
      },
    },
  ])(
    "holds an over-task-limit failure from $source and keeps the 402 on the checkpoint",
    async ({ source, run }) => {
      const { checkpointFor, release } = await tickOneStep({
        name: `hold-over-task-limit-${source}`,
        maxAttempts: 3,
        run,
      });

      const failed = checkpointFor("failed");
      expect(failed.retry_count).toBe(1);
      expect(failed.next_retry_at).toBeDefined();
      expect(failed.error_metadata).toEqual({
        cause: "over_task_limit",
        statusCode: 402,
      });

      expect(release).toMatchObject({
        status: "waiting",
        run_state: { status: "held", reason: "over_task_limit" },
      });
      expect(release.run_state).not.toHaveProperty("detail");
    },
  );

  it("holds a restricted app failure", async () => {
    const { checkpointFor, release } = await tickOneStep({
      name: "hold-restricted-app",
      maxAttempts: 3,
      run: throwRestrictedApp,
    });

    const failed = checkpointFor("failed");
    expect(failed.retry_count).toBe(1);
    expect(failed.next_retry_at).toBeDefined();
    expect(failed.error_metadata).toEqual({
      cause: "access_restricted_app",
    });

    expect(release).toMatchObject({
      status: "waiting",
      run_state: { status: "held", reason: "app_restriction" },
    });
    expect(release.run_state).not.toHaveProperty("detail");
  });

  it("holds a banned action failure", async () => {
    const { checkpointFor, release } = await tickOneStep({
      name: "hold-banned-action",
      maxAttempts: 3,
      run: throwBannedAction,
    });

    const failed = checkpointFor("failed");
    expect(failed.retry_count).toBe(1);
    expect(failed.next_retry_at).toBeDefined();
    expect(failed.error_metadata).toEqual({
      cause: "banned_app_action",
    });

    expect(release).toMatchObject({
      status: "waiting",
      run_state: { status: "held", reason: "banned_app_action" },
    });
    expect(release.run_state).not.toHaveProperty("detail");
  });

  it.each([500, 429, 401])(
    "reports a %d without holding",
    async (statusCode) => {
      const { checkpointFor, release } = await tickOneStep({
        name: `no-hold-${statusCode}`,
        maxAttempts: 3,
        run: async () => {
          throw Object.assign(new Error("upstream failure"), { statusCode });
        },
      });

      const failed = checkpointFor("failed");
      expect(failed.error_metadata).toEqual({ cause: "unknown", statusCode });
      expect(failed.next_retry_at).toBeDefined();
      expect(release.status).toBe("waiting");
      expect(release).not.toHaveProperty("run_state");
    },
  );

  it("omits error_metadata on a completed checkpoint", async () => {
    const { checkpointFor } = await tickOneStep({
      name: "metadata-completed",
      maxAttempts: 1,
      run: async () => "done",
    });
    expect(checkpointFor("completed")).not.toHaveProperty("error_metadata");
  });

  // Do not pin which differing hold wins; that follows step-settlement order.
  it("attaches a single directive when several steps fail in one tick", async () => {
    const client = new MemoryClient();
    const releaseSpy = vi.spyOn(client, "release");
    const durable = defineDurable("hold-two-steps", async (ctx) => {
      const step = (name: string) =>
        ctx.step({ name, maxAttempts: 3, run: throwStaleAuth });
      await Promise.allSettled([step("first"), step("second")]);
      return "unreachable";
    });

    await runTick(durable, { client, input: {} });

    expect(releaseSpy).toHaveBeenCalledTimes(1);
    expect(releaseSpy.mock.calls[0]![1]).toMatchObject({
      status: "waiting",
      run_state: { status: "held", reason: "stale_authentication" },
    });
  });

  it("sends no directive when the tick completes despite a held-eligible failure", async () => {
    const client = new MemoryClient();
    const releaseSpy = vi.spyOn(client, "release");
    const durable = defineDurable("hold-unawaited", async (ctx) => {
      // Started but never awaited, so the workflow resolves while the step is
      // still failing underneath it.
      void ctx
        .step({ name: "fire-and-forget", maxAttempts: 3, run: throwStaleAuth })
        .catch(() => undefined);
      return "done";
    });

    await runTick(durable, { client, input: {} });

    const [, release] = releaseSpy.mock.calls[0]!;
    expect(release.status).toBe("completed");
    expect(release).not.toHaveProperty("run_state");
  });
});

// A held step needs no resume short-circuit: it is an ordinary in-backoff
// failed step, so the existing next_retry_at time gate re-runs it.
describe("Held step resume", () => {
  async function runTwoTicks({
    name,
    maxAttempts,
    run,
  }: {
    name: string;
    maxAttempts: number;
    run: () => Promise<unknown>;
  }) {
    const clock = new MockClock();
    const client = new MemoryClient({ clock });
    const checkpointSpy = vi.spyOn(client, "checkpoint");
    const releaseSpy = vi.spyOn(client, "release");
    const durable = defineDurable(name, async (ctx) =>
      ctx.step({
        name: "call-partner",
        maxAttempts,
        retryDelaySeconds: 5,
        run,
      }),
    );

    const tick1 = await runTick(durable, { client, input: {}, clock });
    expect(tick1.done).toBe(false);
    clock.advance(10_000);
    const tick2 = await runTick(durable, {
      client,
      executionId: tick1.executionId,
      input: {},
      clock,
    });
    return { checkpointSpy, releaseSpy, tick2 };
  }

  it("re-executes once next_retry_at has passed", async () => {
    let attempts = 0;
    const { releaseSpy, tick2 } = await runTwoTicks({
      name: "held-resume",
      maxAttempts: 3,
      // The user reconnects after the first attempt fails.
      run: async () => (attempts++ === 0 ? throwStaleAuth() : "ok"),
    });

    expect(releaseSpy.mock.calls[0]![1]).toMatchObject({
      status: "waiting",
      run_state: { status: "held", reason: "stale_authentication" },
    });
    expect(attempts).toBe(2);
    expect(tick2.done).toBe(true);
    expect(tick2.result).toBe("ok");
  });

  it("burns one attempt per hold cycle and terminally fails at maxAttempts", async () => {
    let attempts = 0;
    const { checkpointSpy, releaseSpy, tick2 } = await runTwoTicks({
      name: "held-attempt-burn",
      maxAttempts: 2,
      run: async () => {
        attempts++;
        return throwStaleAuth();
      },
    });

    // One attempt burns per hold cycle: failed at retry_count 1, then the
    // second and last attempt exhausts (still carrying the cause) and the run
    // fails terminally rather than parking again — the server ignores
    // run_state on anything but a waiting release, and a step that can never
    // run again must not park the run.
    const checkpointFor = (status: string) =>
      checkpointSpy.mock.calls.find(
        ([, req]) => req.operation.status === status,
      )![1].operation;
    expect(checkpointFor("failed").retry_count).toBe(1);
    expect(checkpointFor("exhausted").error_metadata).toEqual({
      cause: "stale_authentication",
    });
    expect(attempts).toBe(2);
    expect(tick2.done).toBe(true);
    const lastRelease =
      releaseSpy.mock.calls[releaseSpy.mock.calls.length - 1]![1];
    expect(lastRelease.status).toBe("failed");
    expect(lastRelease).not.toHaveProperty("run_state");
  });
});

describe("Wait Time Gating", () => {
  it("wait with elapsed resume_at auto-completes", async () => {
    const clock = new MockClock();
    const client = new MemoryClient({ clock });

    const durable = defineDurable("wait-auto-complete", async (ctx) => {
      await ctx.wait("elapsed-wait", 10);
      return "completed";
    });

    const { id: execId } = await client.create({
      name: "wait-auto-complete",
      input: {},
    });
    await client.checkpoint(execId, {
      lease_token: "test",
      operation: {
        name: "elapsed-wait",
        type: "wait",
        status: "pending",
        resume_at: new Date(clock.now() - 5000).toISOString(),
      },
    });

    const result = await runTick(durable, {
      client,
      executionId: execId,
      input: {},
      clock,
    });

    expect(result.done).toBe(true);
    expect(result.result).toBe("completed");

    const ops = client.getOperations(execId);
    const waitOp = ops.find((op) => op.name === "elapsed-wait");
    expect(waitOp?.status).toBe("completed");
  });

  it("wait with future resume_at stays pending", async () => {
    const clock = new MockClock();
    const client = new MemoryClient({ clock });

    const durable = defineDurable("wait-future", async (ctx) => {
      await ctx.wait("future-wait", 10);
      return "completed";
    });

    const { id: execId } = await client.create({
      name: "wait-future",
      input: {},
    });
    await client.checkpoint(execId, {
      lease_token: "test",
      operation: {
        name: "future-wait",
        type: "wait",
        status: "pending",
        resume_at: new Date(clock.now() + 60_000).toISOString(),
      },
    });

    const result = await runTick(durable, {
      client,
      executionId: execId,
      input: {},
      clock,
    });

    expect(result.done).toBe(false);

    const ops = client.getOperations(execId);
    const waitOp = ops.find((op) => op.name === "future-wait");
    expect(waitOp?.status).toBe("pending");
  });

  it("wait auto-completes on subsequent checkout after clock advance", async () => {
    // Exercises the coordination contract: a single MockClock instance is
    // shared between runTick (which sets resume_at via ctx.wait) and the
    // client (which evaluates resume_at at checkout). Advancing the shared
    // clock past resume_at must cause the next checkout to mark the wait
    // completed and the run to resume.
    const clock = new MockClock();
    const client = new MemoryClient({ clock });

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
  });
});

describe("Callback Time Gating", () => {
  it("callback delivery succeeds when mock clock has not advanced past expires_at", async () => {
    // Without using this.clock in the expiry check, wall-clock time (years
    // past the MockClock anchor) would mark the callback expired immediately.
    const clock = new MockClock();
    const client = new MemoryClient({ clock });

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
    // timeoutSeconds call sites resolve a CallbackResult; `at` is
    // the journaled completed_at (delivery happened at the clock anchor).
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
    const client = new MemoryClient({ clock });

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

describe("createClient clock forwarding", () => {
  it("forwards clock to the memory adapter", async () => {
    // Without forwarding, the default client uses defaultClock and the high-
    // level `durable(input, { clock })` API silently splits time sources.
    const clock = new MockClock();
    const client = createClient({ adapter: "memory" }, { clock });

    const { id: execId } = await client.create({
      name: "forward-memory",
      input: {},
    });
    await client.checkpoint(execId, {
      lease_token: "test",
      operation: {
        name: "w",
        type: "wait",
        status: "pending",
        resume_at: new Date(clock.now() + 60_000).toISOString(),
      },
    });

    const first = await client.checkout(execId);
    if (!first.leased) {
      throw new Error("expected first checkout to lease");
    }
    expect(first.operations.find((o) => o.name === "w")?.status).toBe(
      "pending",
    );

    clock.advance(61_000);

    const second = await client.checkout(execId);
    if (!second.leased) {
      throw new Error("expected second checkout to lease");
    }
    expect(second.operations.find((o) => o.name === "w")?.status).toBe(
      "completed",
    );
  });
});

describe("Complex Scenarios", () => {
  it("mixed steps, waits, callbacks", async () => {
    const client = new MemoryClient();
    const durable = defineDurable("mixed", async (ctx) => {
      const data = await ctx.step("fetch-data", async () => ({ value: 42 }));
      const [callbackPromise] = await ctx.createCallback({ name: "approval" });
      await ctx.wait("short-wait", 5);
      const approval = await callbackPromise;
      return { data, approval };
    });

    const result1 = await runTick(durable, { client, input: {} });
    expect(result1.done).toBe(false);

    const ops = client.getOperations(result1.executionId!);
    expect(
      ops.some((op) => op.name === "fetch-data" && op.status === "completed"),
    ).toBe(true);
    expect(
      ops.some((op) => op.name === "approval" && op.status === "pending"),
    ).toBe(true);
    expect(
      ops.some((op) => op.name === "short-wait" && op.status === "pending"),
    ).toBe(true);
  });

  it("pathological (parallel steps + waits + callback)", async () => {
    const client = new MemoryClient();
    const durable = defineDurable("pathological", async (ctx) => {
      const [callbackPromise] = await ctx.createCallback("cb");

      const results = await Promise.all([
        ctx.step("step-1", async () => "ok-1"),
        ctx.step("step-2", async () => "ok-2"),
        ctx.step("step-3", async () => "ok-3"),
        callbackPromise,
        ctx.wait("wait-1", 10),
        ctx.wait("wait-2", 60),
      ]);

      return { results };
    });

    const result = await runTick(durable, { client, input: {} });

    expect(result.done).toBe(false);

    const ops = client.getOperations(result.executionId!);
    const completedSteps = ops.filter(
      (op) => op.type === "step" && op.status === "completed",
    );
    expect(completedSteps.length).toBe(3);

    const pendingWaits = ops.filter(
      (op) => op.type === "wait" && op.status === "pending",
    );
    expect(pendingWaits.length).toBe(2);

    const pendingCallbacks = ops.filter(
      (op) => op.type === "callback" && op.status === "pending",
    );
    expect(pendingCallbacks.length).toBe(1);
  });

  it("step retry options", async () => {
    const client = new MemoryClient();
    let attempt = 0;

    const durable = defineDurable("retry-options", async (ctx) => {
      return await ctx.step({
        name: "custom-retry",
        maxAttempts: 2,
        retryDelaySeconds: 1,
        run: async () => {
          attempt++;
          if (attempt < 2) {
            throw new Error("Temporary failure");
          }
          return "success";
        },
      });
    });

    const result1 = await runTick(durable, { client, input: {} });
    expect(result1.done).toBe(false);

    const ops = client.getOperations(result1.executionId!);
    const op = ops.find((o) => o.name === "custom-retry");
    expect(op?.max_attempts).toBe(2);

    const retryAt = new Date(op!.next_retry_at!).getTime();
    const now = Date.now();
    const delayMs = retryAt - now;
    expect(delayMs).toBeGreaterThan(500);
    expect(delayMs).toBeLessThan(2000);
  });

  it("object signatures work", async () => {
    const client = new MemoryClient();
    const durable = defineDurable("object-sigs", async (ctx) => {
      const a = await ctx.step({
        name: "step-obj",
        run: async () => 42,
      });

      const waitPromise = ctx.wait({ name: "wait-obj", seconds: 10 });
      const [cbPromise] = await ctx.createCallback("cb-simple");

      await Promise.all([waitPromise, cbPromise]);
      return a;
    });

    const result = await runTick(durable, { client, input: {} });

    expect(result.done).toBe(false);
    const ops = client.getOperations(result.executionId!);
    expect(
      ops.some((op) => op.name === "step-obj" && op.status === "completed"),
    ).toBe(true);
    expect(
      ops.some((op) => op.name === "wait-obj" && op.status === "pending"),
    ).toBe(true);
    expect(
      ops.some((op) => op.name === "cb-simple" && op.status === "pending"),
    ).toBe(true);
  });
});

describe("Falsy Values", () => {
  const falsyValues = [false, 0, ""] as const;

  for (const value of falsyValues) {
    it(`step returning ${JSON.stringify(value)} survives replay`, async () => {
      const client = new MemoryClient();
      const durable = defineDurable("falsy-test", async (ctx) => {
        return await ctx.step("falsy-step", async () => value);
      });

      // First tick - executes step
      const r1 = await runTick(durable, { client, input: {} });
      expect(r1.done).toBe(true);
      expect(r1.result).toBe(value);

      // Second tick - replays from checkpoint
      const r2 = await runTick(durable, {
        client,
        executionId: r1.executionId,
        input: {},
      });
      expect(r2.done).toBe(true);
      expect(r2.result).toBe(value);
    });
  }

  it("falsy values in parallel steps survive replay", async () => {
    const client = new MemoryClient();
    const durable = defineDurable("falsy-parallel", async (ctx) => {
      const [boolFalse, numZero, emptyStr] = await Promise.all([
        ctx.step("return-false", async () => false),
        ctx.step("return-zero", async () => 0),
        ctx.step("return-empty", async () => ""),
      ]);
      return { boolFalse, numZero, emptyStr };
    });

    // First tick
    const r1 = await runTick(durable, { client, input: {} });
    expect(r1.done).toBe(true);
    expect(r1.result).toEqual({ boolFalse: false, numZero: 0, emptyStr: "" });

    // Replay
    const r2 = await runTick(durable, {
      client,
      executionId: r1.executionId,
      input: {},
    });
    expect(r2.done).toBe(true);
    expect(r2.result).toEqual({ boolFalse: false, numZero: 0, emptyStr: "" });
  });
});

describe("Multi-Tick Lifecycle", () => {
  it("full replay lifecycle (many ticks)", async () => {
    const client = new MemoryClient();
    const callLog: string[] = [];

    const durable = defineDurable("full-lifecycle", async (ctx) => {
      callLog.push("start");

      const a = await ctx.step("fetch-data", async () => {
        callLog.push("fetch-data");
        return { userId: 123 };
      });

      callLog.push("after-fetch");

      await ctx.wait("short-delay", 1);
      callLog.push("after-wait");

      const [cbPromise] = await ctx.createCallback("approval");
      callLog.push("callback-created");

      const approval = await cbPromise;
      callLog.push("callback-received");

      const b = await ctx.step("process-approval", async () => {
        callLog.push("process-approval");
        return { ...a, approved: (approval as { yes: boolean }).yes };
      });

      return b;
    });

    // Tick 1: step completes, wait suspends
    callLog.length = 0;
    const tick1 = await runTick(durable, { client, input: {} });
    expect(tick1.done).toBe(false);
    expect(callLog).toContain("fetch-data");
    expect(callLog).toContain("after-fetch");
    expect(callLog).not.toContain("after-wait");

    // Tick 2: wait still pending
    callLog.length = 0;
    const tick2 = await runTick(durable, {
      client,
      executionId: tick1.executionId,
      input: {},
    });
    expect(tick2.done).toBe(false);
    expect(callLog).not.toContain("fetch-data");
    expect(callLog).not.toContain("after-wait");

    // Simulate time passing
    const ops = client.getOperations(tick1.executionId!);
    const waitOp = ops.find((op) => op.name === "short-delay");
    if (waitOp) {
      waitOp.resume_at = new Date(Date.now() - 1000).toISOString();
    }

    // Tick 3: wait auto-completes, callback suspends
    callLog.length = 0;
    const tick3 = await runTick(durable, {
      client,
      executionId: tick1.executionId,
      input: {},
    });
    expect(tick3.done).toBe(false);
    expect(callLog).not.toContain("fetch-data");
    expect(callLog).toContain("after-wait");
    expect(callLog).toContain("callback-created");
    expect(callLog).not.toContain("callback-received");

    // Tick 4: callback still pending
    callLog.length = 0;
    const tick4 = await runTick(durable, {
      client,
      executionId: tick1.executionId,
      input: {},
    });
    expect(tick4.done).toBe(false);
    expect(callLog).not.toContain("callback-received");

    // Deliver callback
    const callbackOp = ops.find((op) => op.name === "approval");
    if (callbackOp?.callback_token) {
      await client.deliverCallback(callbackOp.callback_token, { yes: true });
    }

    // Tick 5: callback delivered, execution completes
    callLog.length = 0;
    const tick5 = await runTick(durable, {
      client,
      executionId: tick1.executionId,
      input: {},
    });
    expect(tick5.done).toBe(true);
    expect(callLog).toContain("callback-received");
    expect(callLog).toContain("process-approval");
    expect(
      (tick5.result as { userId: number; approved: boolean })?.userId,
    ).toBe(123);
    expect(
      (tick5.result as { userId: number; approved: boolean })?.approved,
    ).toBe(true);
  });

  it("replay with multiple sequential waits", async () => {
    const client = new MemoryClient();
    const callLog: string[] = [];

    const durable = defineDurable("multi-wait", async (ctx) => {
      callLog.push("start");

      await ctx.step("s1", async () => {
        callLog.push("s1");
        return 1;
      });

      await ctx.wait("w1", 10);
      callLog.push("after-w1");

      await ctx.wait("w2", 10);
      callLog.push("after-w2");

      await ctx.wait("w3", 10);
      callLog.push("after-w3");

      return "done";
    });

    // Tick 1: step completes, first wait suspends
    const tick1 = await runTick(durable, { client, input: {} });
    expect(tick1.done).toBe(false);

    // Complete w1
    const ops = client.getOperations(tick1.executionId!);
    const w1 = ops.find((op) => op.name === "w1");
    w1!.resume_at = new Date(Date.now() - 1000).toISOString();

    // Tick 2: w1 auto-completes, w2 suspends
    callLog.length = 0;
    const tick2 = await runTick(durable, {
      client,
      executionId: tick1.executionId,
      input: {},
    });
    expect(tick2.done).toBe(false);
    expect(callLog).toContain("after-w1");
    expect(callLog).not.toContain("after-w2");

    // Complete w2
    const w2 = ops.find((op) => op.name === "w2");
    w2!.resume_at = new Date(Date.now() - 1000).toISOString();

    // Tick 3: w2 auto-completes, w3 suspends
    callLog.length = 0;
    const tick3 = await runTick(durable, {
      client,
      executionId: tick1.executionId,
      input: {},
    });
    expect(tick3.done).toBe(false);
    expect(callLog).toContain("after-w2");
    expect(callLog).not.toContain("after-w3");

    // Complete w3
    const w3 = ops.find((op) => op.name === "w3");
    w3!.resume_at = new Date(Date.now() - 1000).toISOString();

    // Tick 4: w3 auto-completes, done
    callLog.length = 0;
    const tick4 = await runTick(durable, {
      client,
      executionId: tick1.executionId,
      input: {},
    });
    expect(tick4.done).toBe(true);
    expect(callLog).toContain("after-w3");
    expect(tick4.result).toBe("done");
  });

  it("multi-tick execution (step + wait + step)", async () => {
    const client = new MemoryClient();
    const callLog: string[] = [];

    const durable = defineDurable("multi-tick", async (ctx) => {
      callLog.push("start");

      const a = await ctx.step("step-a", async () => {
        callLog.push("step-a");
        return 10;
      });

      await ctx.wait("pause", 30);
      callLog.push("after-wait");

      const b = await ctx.step("step-b", async () => {
        callLog.push("step-b");
        return a * 2;
      });

      return b;
    });

    // Tick 1: step-a completes, wait suspends
    const tick1 = await runTick(durable, { client, input: {} });
    expect(tick1.done).toBe(false);
    expect(callLog).toContain("step-a");
    expect(callLog).not.toContain("after-wait");

    // Simulate wait completion
    const ops = client.getOperations(tick1.executionId!);
    const waitOp = ops.find((op) => op.name === "pause");
    if (waitOp) waitOp.status = "completed";

    // Tick 2: replay step-a, complete wait, step-b completes
    callLog.length = 0;
    const tick2 = await runTick(durable, {
      client,
      executionId: tick1.executionId,
      input: {},
    });

    expect(tick2.done).toBe(true);
    expect(tick2.result).toBe(20);
    expect(callLog).not.toContain("step-a"); // Replay, not re-execute
    expect(callLog).toContain("after-wait");
    expect(callLog).toContain("step-b");
  });
});

describe("Callback HTTP Semantics", () => {
  it("already-completed callback returns error", async () => {
    const client = new MemoryClient();

    const durable = defineDurable("callback-double-delivery", async (ctx) => {
      const [promise] = await ctx.createCallback("approval");
      return await promise;
    });

    // First tick: creates callback
    const tick1 = await runTick(durable, { client, input: {} });
    expect(tick1.done).toBe(false);

    const ops = client.getOperations(tick1.executionId!);
    const callbackOp = ops.find((o) => o.name === "approval");
    expect(callbackOp?.callback_token).toBeDefined();

    // First delivery - should succeed (payload is raw, no wrapper)
    const result1 = await client.callback(callbackOp!.callback_token!, {
      approved: true,
    });
    expect(result1).toMatchObject({ ok: true });

    await expect(
      client.callback(callbackOp!.callback_token!, { approved: false }),
    ).rejects.toBeInstanceOf(CallbackConflictError);
  });

  it("expired callback throws CallbackExpiredError", async () => {
    const client = new MemoryClient();

    const durable = defineDurable("callback-expired", async (ctx) => {
      const [promise] = await ctx.createCallback({
        name: "approval",
        timeoutSeconds: 60, // minimum timeout (test manipulates expires_at directly)
      });
      return await promise;
    });

    // First tick: creates callback
    const tick1 = await runTick(durable, { client, input: {} });
    expect(tick1.done).toBe(false);

    const ops = client.getOperations(tick1.executionId!);
    const callbackOp = ops.find((o) => o.name === "approval");
    expect(callbackOp?.callback_token).toBeDefined();

    // Simulate expiry by setting expires_at in the past
    callbackOp!.expires_at = new Date(Date.now() - 1000).toISOString();

    await expect(
      client.callback(callbackOp!.callback_token!, { approved: true }),
    ).rejects.toBeInstanceOf(CallbackExpiredError);
  });

  it("not found callback returns error", async () => {
    const client = new MemoryClient();

    // Deliver to non-existent callback (raw payload)
    const result = await client.callback("nonexistent-token-12345", {
      approved: true,
    });
    expect(result).toMatchObject({ error: "not_found" });
  });
});

describe("Checkpoint Failure Handling", () => {
  it("should complete tick with error when wait() checkpoint fails", async () => {
    const memClient = new MemoryClient();
    const mockClient: DurableClient = {
      callbackBaseUrl: memClient.callbackBaseUrl,
      create: memClient.create.bind(memClient),
      checkout: memClient.checkout.bind(memClient),
      release: memClient.release.bind(memClient),
      callback: memClient.callback.bind(memClient),
      checkpoint: vi.fn().mockRejectedValue(new Error("Network error")),
    };

    const durable = defineDurable("wait-checkpoint-failure", async (ctx) => {
      await ctx.wait("pause", 60); // This checkpoint will fail
      return "done";
    });

    // Should NOT hang - should complete with error
    const result = await runTick(durable, {
      client: mockClient,
      input: {},
    });

    expect(result.error).toBeDefined();
    expect(result.error?.message).toContain("Network error");
  });

  it("should complete tick with error when createCallback() checkpoint fails", async () => {
    const memClient = new MemoryClient();
    const mockClient: DurableClient = {
      callbackBaseUrl: memClient.callbackBaseUrl,
      create: memClient.create.bind(memClient),
      checkout: memClient.checkout.bind(memClient),
      release: memClient.release.bind(memClient),
      callback: memClient.callback.bind(memClient),
      checkpoint: vi.fn().mockRejectedValue(new Error("Network error")),
    };

    const durable = defineDurable(
      "callback-checkpoint-failure",
      async (ctx) => {
        const [, url] = await ctx.createCallback("approval"); // This checkpoint will fail
        return url;
      },
    );

    const result = await runTick(durable, {
      client: mockClient,
      input: {},
    });

    expect(result.error).toBeDefined();
    expect(result.error?.message).toContain("Network error");
  });
});

describe("Dormancy and in-flight checkpoints", () => {
  it("does not release while a parallel branch's createCallback checkpoint is in flight", async () => {
    const server = new MemoryClient();
    const calls: string[] = [];
    // Callback checkpoints take longer than the 50ms settle delay.
    const client: DurableClient = Object.assign(Object.create(server), {
      async checkpoint(
        id: string,
        req: Parameters<DurableClient["checkpoint"]>[1],
      ) {
        const op = `${req.operation.name} ${req.operation.status}`;
        calls.push(`checkpoint ${op}`);
        if (req.operation.type === "callback") {
          await new Promise((r) => setTimeout(r, 200));
        }
        const res = await server.checkpoint(id, req);
        calls.push(`checkpoint ${op} answered`);
        return res;
      },
      async release(id: string, req: Parameters<DurableClient["release"]>[1]) {
        calls.push(`release ${req.status}`);
        return server.release(id, req);
      },
    });
    const durable = defineDurable("parallel-branches", async (ctx) => {
      await Promise.all([
        ctx.wait("cool-off", 3600),
        (async () => {
          const [approval, url] = await ctx.createCallback("approval");
          await ctx.step("send-link", async () => {
            calls.push("send-link body");
            return url;
          });
          return approval;
        })(),
      ]);
      return "done";
    });

    const created = await server.create({
      name: "parallel-branches",
      input: {},
    });
    await runTick(durable, { client, executionId: created.id });
    // Let anything still running after the release finish.
    await new Promise((r) => setTimeout(r, 400));

    expect(calls.at(-1)).toBe("release waiting");
    expect(calls).toContain("checkpoint send-link completed answered");
  });
});

describe("Work after release", () => {
  it("starts no step after a failed Promise.all branch has released the tick", async () => {
    const server = new MemoryClient();
    const calls: string[] = [];
    const client: DurableClient = Object.assign(Object.create(server), {
      async checkpoint(
        id: string,
        req: Parameters<DurableClient["checkpoint"]>[1],
      ) {
        calls.push(`checkpoint ${req.operation.name} ${req.operation.status}`);
        return server.checkpoint(id, req);
      },
      async release(id: string, req: Parameters<DurableClient["release"]>[1]) {
        calls.push(`release ${req.status}`);
        return server.release(id, req);
      },
    });
    const durable = defineDurable("fail-beside-branch", async (ctx) => {
      await Promise.all([
        ctx.step({
          name: "a",
          maxAttempts: 1,
          run: async () => {
            throw new Error("partner API is down");
          },
        }),
        (async () => {
          await ctx.step("b1", async () => {
            await new Promise((r) => setTimeout(r, 100));
            return 1;
          });
          await ctx.step("b2", async () => {
            calls.push("b2 body");
            return 2;
          });
        })(),
      ]);
    });

    const created = await server.create({
      name: "fail-beside-branch",
      input: {},
    });
    const result = await runTick(durable, { client, executionId: created.id });
    expect(result.error).toBeDefined();
    // Let the other branch run on.
    await new Promise((r) => setTimeout(r, 300));

    const released = calls.indexOf("release failed");
    expect(released).toBeGreaterThanOrEqual(0);
    expect(calls.slice(released + 1)).not.toContain("b2 body");
  });
});

describe("Step output schema", () => {
  // A workflow brings its own zod, often a different version from this
  // package's, so the schema is typed by shape rather than as our zod class.
  it("accepts a schema that is not this package's zod", async () => {
    const client = new MemoryClient();
    const foreignSchema = {
      parse: (data: unknown) => data as { email: string },
    };

    const durable = defineDurable("step-foreign-schema", async (ctx) => {
      const user = await ctx.step({
        name: "fetch",
        run: async () => ({ email: "a@example.com" }),
        outputSchema: foreignSchema,
      });
      expectTypeOf(user).toEqualTypeOf<{ email: string }>();
      return user.email;
    });

    const result = await runTick(durable, { client, input: {} });
    expect(result.result).toBe("a@example.com");
  });
});

describe("Callback Payload Schema", () => {
  it("validates callback payload against Zod schema", async () => {
    const client = new MemoryClient();
    const ApprovalSchema = z.object({
      approved: z.boolean(),
      reason: z.string().optional(),
    });

    const durable = defineDurable("schema-validation", async (ctx) => {
      const [promise] = await ctx.createCallback({
        name: "approval",
        payloadSchema: ApprovalSchema,
      });
      return await promise;
    });

    // First tick: creates callback
    const tick1 = await runTick(durable, { client, input: {} });
    expect(tick1.done).toBe(false);

    // Verify schema was stored (zodToJsonSchema wraps in an object with $schema)
    const ops = client.getOperations(tick1.executionId!);
    const callbackOp = ops.find((o) => o.name === "approval");
    expect(callbackOp?.payload_schema).toBeDefined();
    const schema = callbackOp?.payload_schema as Record<string, unknown>;
    expect(schema.type).toBe("object");
    expect(schema.properties).toMatchObject({
      approved: { type: "boolean" },
      reason: { type: "string" },
    });
    expect(schema.required).toContain("approved");

    // Deliver INVALID payload (missing required 'approved' boolean)
    // Use client.callback() directly to get the full response object (raw payload, no wrapper)
    const invalidResult = await client.callback(callbackOp!.callback_token!, {
      reason: "no approved field",
    });
    expect(invalidResult).toMatchObject({ error: "validation_failed" });

    // Deliver VALID payload (raw payload, no wrapper)
    const validResult = await client.callback(callbackOp!.callback_token!, {
      approved: true,
      reason: "looks good",
    });
    expect(validResult).toMatchObject({ ok: true });

    // Second tick: callback delivered, execution completes
    const tick2 = await runTick(durable, {
      client,
      executionId: tick1.executionId,
      input: {},
    });
    expect(tick2.done).toBe(true);
    expect(tick2.result).toMatchObject({
      approved: true,
      reason: "looks good",
    });
  });

  it("accepts a schema that is not this package's zod", async () => {
    const client = new MemoryClient();
    const foreignSchema = {
      parse: (data: unknown) => data as { approved: boolean },
      toJSONSchema: () => ({
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: { approved: { type: "boolean" } },
        required: ["approved"],
      }),
    };
    // The payload schema is sent to the server as JSON Schema, so a schema
    // without toJSONSchema (zod 3, or zod before 4.2) is turned away.
    expectTypeOf({ parse: foreignSchema.parse }).not.toExtend<
      NonNullable<CallbackOptions<{ approved: boolean }>["payloadSchema"]>
    >();

    const durable = defineDurable("foreign-schema", async (ctx) => {
      const [promise] = await ctx.createCallback({
        name: "approval",
        payloadSchema: foreignSchema,
      });
      const payload = await promise;
      expectTypeOf(payload).toEqualTypeOf<{ approved: boolean }>();
      return payload;
    });

    const tick1 = await runTick(durable, { client, input: {} });
    const callbackOp = client
      .getOperations(tick1.executionId!)
      .find((o) => o.name === "approval");
    expect(callbackOp?.payload_schema).toEqual({
      type: "object",
      properties: { approved: { type: "boolean" } },
      required: ["approved"],
    });
    expect(
      await client.callback(callbackOp!.callback_token!, { approved: "yes" }),
    ).toMatchObject({ error: "validation_failed" });
  });

  it("callback without schema accepts any payload", async () => {
    const client = new MemoryClient();

    const durable = defineDurable("no-schema", async (ctx) => {
      const [promise] = await ctx.createCallback("approval");
      return await promise;
    });

    const tick1 = await runTick(durable, { client, input: {} });
    expect(tick1.done).toBe(false);

    const ops = client.getOperations(tick1.executionId!);
    const callbackOp = ops.find((o) => o.name === "approval");
    expect(callbackOp?.payload_schema).toBeUndefined();

    // Any payload should be accepted - use client.callback() for full response (raw payload)
    const result = await client.callback(callbackOp!.callback_token!, {
      anything: "works",
    });
    expect(result).toMatchObject({ ok: true });
  });

  it("validation_failed includes error details", async () => {
    const client = new MemoryClient();
    const StrictSchema = z.object({
      value: z.number(),
      name: z.string(),
    });

    const durable = defineDurable("validation-details", async (ctx) => {
      const [promise] = await ctx.createCallback({
        name: "approval",
        payloadSchema: StrictSchema,
      });
      return await promise;
    });

    // First tick: creates callback
    const tick1 = await runTick(durable, { client, input: {} });
    expect(tick1.done).toBe(false);

    const ops = client.getOperations(tick1.executionId!);
    const callbackOp = ops.find((o) => o.name === "approval");

    // Deliver invalid payload - should return validation_failed with details (raw payload)
    const result = await client.callback(callbackOp!.callback_token!, {
      value: "not-a-number", // wrong type, missing name
    });

    expect(result).toMatchObject({ error: "validation_failed" });
    expect("details" in result).toBe(true);
    if ("details" in result) {
      // Should have AJV error details (array of validation errors)
      expect(Array.isArray(result.details)).toBe(true);
      expect(result.details.length).toBeGreaterThan(0);
      // Each error should have instancePath and message
      const detail = result.details[0] as {
        instancePath?: string;
        message?: string;
      };
      expect(detail.instancePath).toBeDefined();
      expect(detail.message).toBeDefined();
    }
  });
});

describe("Limit Validation", () => {
  it("rejects sub-second (non-integer) wait durations", async () => {
    const client = new MemoryClient();

    const durable = defineDurable("wait-fractional", async (ctx) => {
      await ctx.wait("pause", 0.5);
      return "done";
    });

    const result = await runTick(durable, { client, input: {} });
    expect(result.error?.message).toContain("whole number of seconds");
  });

  it("rejects wait duration below minimum (1 second)", async () => {
    const client = new MemoryClient();

    const durable = defineDurable("wait-too-short", async (ctx) => {
      await ctx.wait("pause", 0); // below 1 second minimum
      return "done";
    });

    const result = await runTick(durable, { client, input: {} });
    expect(result.error?.message).toContain("must be between");
  });

  it("rejects wait duration above maximum (1 year)", async () => {
    const client = new MemoryClient();
    const twoYearsInSeconds = 2 * 365 * 24 * 60 * 60;

    const durable = defineDurable("wait-too-long", async (ctx) => {
      await ctx.wait("pause", twoYearsInSeconds);
      return "done";
    });

    const result = await runTick(durable, { client, input: {} });
    expect(result.error?.message).toContain("must be between");
  });

  it("rejects callback timeout below minimum (1 minute)", async () => {
    const client = new MemoryClient();

    const durable = defineDurable("callback-too-short", async (ctx) => {
      await ctx.createCallback({
        name: "approval",
        timeoutSeconds: 30, // below 60 second minimum
      });
      return "done";
    });

    const result = await runTick(durable, { client, input: {} });
    expect(result.error?.message).toContain("below minimum");
  });

  it("rejects callback timeout above maximum (1 year)", async () => {
    const client = new MemoryClient();
    const twoYearsInSeconds = 2 * 365 * 24 * 60 * 60;

    const durable = defineDurable("callback-too-long", async (ctx) => {
      await ctx.createCallback({
        name: "approval",
        timeoutSeconds: twoYearsInSeconds,
      });
      return "done";
    });

    const result = await runTick(durable, { client, input: {} });
    expect(result.error?.message).toContain("exceeds maximum");
  });

  it("rejects max_attempts below minimum (1)", async () => {
    const client = new MemoryClient();

    const durable = defineDurable("attempts-too-low", async (ctx) => {
      return await ctx.step({
        name: "work",
        maxAttempts: 0,
        run: async () => "done",
      });
    });

    const result = await runTick(durable, { client, input: {} });
    expect(result.error?.message).toContain("below minimum");
  });

  it("rejects max_attempts above maximum (100)", async () => {
    const client = new MemoryClient();

    const durable = defineDurable("attempts-too-high", async (ctx) => {
      return await ctx.step({
        name: "work",
        maxAttempts: 1000,
        run: async () => "done",
      });
    });

    const result = await runTick(durable, { client, input: {} });
    expect(result.error?.message).toContain("exceeds maximum");
  });

  it("accepts values at exact boundaries", async () => {
    const client = new MemoryClient();

    // wait at minimum (1 second)
    const waitMin = defineDurable("wait-min", async (ctx) => {
      await ctx.wait("pause", 1);
      return "suspended";
    });
    const waitMinResult = await runTick(waitMin, { client, input: {} });
    expect(waitMinResult.done).toBe(false); // suspended, not errored

    // callback at minimum (60 seconds)
    const callbackMin = defineDurable("callback-min", async (ctx) => {
      const [promise] = await ctx.createCallback({
        name: "approval",
        timeoutSeconds: 60,
      });
      return await promise; // await to suspend
    });
    const callbackMinResult = await runTick(callbackMin, { client, input: {} });
    expect(callbackMinResult.done).toBe(false);

    // max_attempts at boundaries
    const attemptsMin = defineDurable("attempts-1", async (ctx) => {
      return await ctx.step({
        name: "work",
        maxAttempts: 1,
        run: async () => "done",
      });
    });
    const attemptsMinResult = await runTick(attemptsMin, { client, input: {} });
    expect(attemptsMinResult.done).toBe(true);

    const attemptsMax = defineDurable("attempts-100", async (ctx) => {
      return await ctx.step({
        name: "work",
        maxAttempts: 100,
        run: async () => "done",
      });
    });
    const attemptsMaxResult = await runTick(attemptsMax, { client, input: {} });
    expect(attemptsMaxResult.done).toBe(true);
  });
});

describe("Externalization replay", () => {
  // Precomputed zstd-compressed fixture (matches bundle.test.ts) so this
  // test doesn't depend on Node 23+/24+'s `zlib.zstdCompressSync`.
  //   JSON: {"result":{"value":42,"nested":{"ok":true}}}
  const FIXTURE_RESULT = { value: 42, nested: { ok: true } };
  const FIXTURE_COMPRESSED =
    "KLUv/SAsYQEAeyJyZXN1bHQiOnsidmFsdWUiOjQyLCJuZXN0ZWQiOnsib2siOnRydWV9fX0=";

  function buildSentinelOp(operationId: string): {
    op: Operation;
    compressed: Uint8Array;
  } {
    const compressed = Uint8Array.from(
      Buffer.from(FIXTURE_COMPRESSED, "base64"),
    );
    const checksum = `sha256:${crypto
      .createHash("sha256")
      .update(compressed)
      .digest("base64")}`;
    const presigned: PresignedBlock = {
      url: "https://s3.example.com/bundle.zst",
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      compressed_checksum: checksum,
      compressed_size: compressed.byteLength,
      uncompressed_size: 50,
      compression: "zstd",
      compression_level: 3,
      zstd_version: "1.5.6",
      envelope_sig: "ignored",
    };
    return {
      compressed,
      op: {
        id: operationId,
        execution_id: "exec-1",
        name: "load-big",
        type: "step",
        status: "completed",
        result: "zd-ext:v1:fake.sentinel",
        retry_count: 0,
        created_at: new Date().toISOString(),
        presigned,
      },
    };
  }

  function buildClient(operations: Operation[]): DurableClient {
    const execution: Execution = {
      id: "exec-1",
      name: "externalized",
      status: "running",
      input: {},
      created_at: new Date().toISOString(),
    };
    return {
      callbackBaseUrl: "memory://callbacks",
      create: async () => ({
        id: execution.id,
        name: execution.name,
        status: "running",
        created_at: execution.created_at,
      }),
      checkout: async () => ({
        leased: true,
        lease_token: "lease-1",
        execution,
        operations,
      }),
      checkpoint: async () => ({
        ok: true,
        operation: operations[0],
      }),
      release: async () => ({ ok: true, done: true }),
      callback: async () => ({ ok: true }),
    };
  }

  it("materializes a sentinel-bearing step result through the determinism guard", async () => {
    // Regression: prior to wrapping readStepResult in guardAllowed, the
    // resolver's `fetch` call ran in GUARDED context and tripped the
    // determinism guard, failing every replay of an externalized step.
    const { op, compressed } = buildSentinelOp("op-1");
    const client = buildClient([op]);
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(compressed, { status: 200 }));

    try {
      const durable = defineDurable("externalized", async (ctx) => {
        return await ctx.step("load-big", async () => FIXTURE_RESULT);
      });

      const result = await runTick(durable, {
        client,
        executionId: "exec-1",
        // guardEnabled defaults to true — explicit here to pin intent
        guardEnabled: true,
      });

      expect(result.error).toBeUndefined();
      expect(result.result).toEqual(FIXTURE_RESULT);
      expect(fetchSpy).toHaveBeenCalledOnce();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("does not throw DeterminismViolation when the resolver fetches under replay", async () => {
    const { op, compressed } = buildSentinelOp("op-2");
    const client = buildClient([op]);
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(compressed, { status: 200 }));

    try {
      const durable = defineDurable("externalized-2", async (ctx) => {
        return await ctx.step("load-big", async () => FIXTURE_RESULT);
      });

      const result = await runTick(durable, {
        client,
        executionId: "exec-1",
      });

      expect(result.error).not.toBeInstanceOf(DeterminismViolation);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("fails the tick if the client omits fetchDeferred and a sentinel arrives", async () => {
    // A sentinel-bearing op with NO presigned block forces the resolver to
    // its fallback path. If the client doesn't implement fetchDeferred,
    // the runner's deferredFetcher wrapper throws — the tick fails rather
    // than silently handing the user the raw sentinel string.
    const sentinelOp: Operation = {
      id: "op-no-deferred",
      execution_id: "exec-1",
      name: "load-big",
      type: "step",
      status: "completed",
      result: "zd-ext:v1:fake.sentinel",
      retry_count: 0,
      created_at: new Date().toISOString(),
      // No presigned block → resolver goes straight to deferredFetcher.
    };
    const execution: Execution = {
      id: "exec-1",
      name: "no-fetch-deferred",
      status: "running",
      input: {},
      created_at: new Date().toISOString(),
    };
    // DurableClient sans `fetchDeferred` — the field is optional on the
    // interface, so this satisfies the type.
    const client: DurableClient = {
      callbackBaseUrl: "memory://callbacks",
      create: async () => ({
        id: execution.id,
        name: execution.name,
        status: "running",
        created_at: execution.created_at,
      }),
      checkout: async () => ({
        leased: true,
        lease_token: "lease-1",
        execution,
        operations: [sentinelOp],
      }),
      checkpoint: async () => ({ ok: true, operation: sentinelOp }),
      release: async () => ({ ok: true, done: true }),
      callback: async () => ({ ok: true }),
    };

    const durable = defineDurable("no-fetch-deferred", async (ctx) => {
      return await ctx.step("load-big", async () => "should-not-run");
    });

    const result = await runTick(durable, { client, executionId: "exec-1" });

    expect(result.error).toBeDefined();
    expect(result.error?.message).toMatch(/fetchDeferred/);
  });

  it("does not suspend mid-hydration when a live blocker settles", async () => {
    // Regression: the completed-step replay path hydrates an externalized
    // result via an async S3 fetch. Before the fix that fetch never
    // registered as ACTIVE work, so when it ran concurrently with a live
    // blocker (here a pending callback), the dormancy tracker saw no ACTIVE
    // op, terminated the tick after settleDelayMs, and abandoned the
    // in-flight hydration, stranding the run. The guard must keep the tick
    // alive until hydration settles.
    const { op, compressed } = buildSentinelOp("op-race");
    const pendingCallback: Operation = {
      id: "op-cb",
      execution_id: "exec-1",
      name: "cb",
      type: "callback",
      status: "pending",
      callback_token: "tok-cb",
      retry_count: 0,
      created_at: new Date().toISOString(),
    };
    const client = buildClient([op, pendingCallback]);

    // Fetch resolves far later than settleDelayMs (500ms vs 10ms). The wide
    // margin keeps the without-fix failure deterministic even under a heavily
    // loaded event loop: an unguarded tick terminates on the 10ms settle timer
    // long before this resolves. With the fix, hydration is ACTIVE so the tick
    // stays alive regardless of the delay.
    const HYDRATION_DELAY_MS = 500;
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation((async () => {
        await new Promise((r) => setTimeout(r, HYDRATION_DELAY_MS));
        return new Response(compressed, { status: 200 });
      }) as unknown as typeof fetch);

    try {
      let hydrated: unknown;
      const durable = defineDurable("ext-dormancy-race", async (ctx) => {
        // Completed externalized step: kicks off hydration synchronously.
        const bigP = ctx.step("load-big", async () => FIXTURE_RESULT);
        // Records the value exactly when hydration resolves, independent of
        // the callback: the observable proof hydration was not abandoned.
        void bigP.then((v) => {
          hydrated = v;
        });
        // Pending callback: the live blocker that drives the tick dormant.
        const [cbP] = await ctx.createCallback("cb");
        await cbP;
        return "unreached";
      });

      const result = await runTick(durable, {
        client,
        executionId: "exec-1",
        settleDelayMs: 10,
      });

      // Tick suspends on the pending callback (never completes)...
      expect(result.result).toBeUndefined();
      // ...but hydration finished first rather than being cut off.
      expect(hydrated).toEqual(FIXTURE_RESULT);
      expect(fetchSpy).toHaveBeenCalledOnce();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe("Callback Expiry Outcome", () => {
  it("workflow observes its own timeout and branches on the expired status", async () => {
    const clock = new MockClock();
    const client = new MemoryClient({ clock });

    const durable = defineDurable("cb-outcome-expired", async (ctx) => {
      const [promise] = await ctx.createCallback({
        name: "approval",
        timeoutSeconds: 60,
      });
      const result = await promise;
      // The uniform `at` is what keeps this fold generic: no per-kind
      // timestamp dispatch.
      return {
        branch: result.status === "delivered" ? "approved" : "escalated",
        at: result.at,
      };
    });

    const result1 = await runTick(durable, { client, input: {}, clock });
    expect(result1.done).toBe(false);
    const execId = result1.executionId!;

    const expiresAt = new Date(clock.now() + 60_000).toISOString();
    clock.advance(61_000);

    const result2 = await runTick(durable, {
      client,
      executionId: execId,
      input: {},
      clock,
    });
    expect(result2.done).toBe(true);
    // `at` is the journaled expires_at, stamped by the client's clock
    // at creation — not re-derived at observation time.
    expect(result2.result).toEqual({ branch: "escalated", at: expiresAt });

    const op = client.getOperations(execId).find((o) => o.name === "approval");
    expect(op?.status).toBe("expired");
    expect(op?.completed_at).toBeUndefined();
  });

  it("late delivery cannot flip the journaled expiry", async () => {
    const clock = new MockClock();
    const client = new MemoryClient({ clock });

    const durable = defineDurable("cb-late-delivery", async (ctx) => {
      const [promise] = await ctx.createCallback({
        name: "approval",
        timeoutSeconds: 60,
      });
      return await promise;
    });

    const result1 = await runTick(durable, { client, input: {}, clock });
    const execId = result1.executionId!;
    const op = client.getOperations(execId).find((o) => o.name === "approval")!;

    clock.advance(61_000);
    // A delivery after the deadline must never flip the journaled expiry; the
    // await sees "expired", never the late payload. (Client-side refusal of
    // the late POST is pinned canonically in shared-callbacks.test.ts.)
    await expect(
      client.callback(op.callback_token!, { approved: true }),
    ).rejects.toBeInstanceOf(CallbackExpiredError);

    const result2 = await runTick(durable, {
      client,
      executionId: execId,
      input: {},
      clock,
    });
    expect(result2.done).toBe(true);
    expect(result2.result).toEqual({ status: "expired", at: op.expires_at });
  });

  it("mixed delivered and expired callbacks settle independently", async () => {
    const clock = new MockClock();
    const client = new MemoryClient({ clock });

    const durable = defineDurable("cb-mixed", async (ctx) => {
      const [shortPromise] = await ctx.createCallback({
        name: "short",
        timeoutSeconds: 60,
      });
      const [longPromise] = await ctx.createCallback({
        name: "long",
        timeoutSeconds: 3600,
      });
      const [short, long] = await Promise.all([shortPromise, longPromise]);
      return { short, long };
    });

    const result1 = await runTick(durable, { client, input: {}, clock });
    const execId = result1.executionId!;
    const longOp = client.getOperations(execId).find((o) => o.name === "long")!;

    const delivered = await client.callback(longOp.callback_token!, {
      ok: true,
    });
    expect(delivered).toEqual({ ok: true });

    const shortExpiresAt = new Date(clock.now() + 60_000).toISOString();
    const deliveredAt = new Date(clock.now()).toISOString();
    clock.advance(61_000);

    const result2 = await runTick(durable, {
      client,
      executionId: execId,
      input: {},
      clock,
    });
    expect(result2.done).toBe(true);
    expect(result2.result).toEqual({
      short: { status: "expired", at: shortExpiresAt },
      long: { status: "delivered", value: { ok: true }, at: deliveredAt },
    });
  });

  it("delivered null payload resolves status delivered (status-keyed, not field-presence)", async () => {
    const clock = new MockClock();
    const client = new MemoryClient({ clock });

    const durable = defineDurable("cb-null-payload", async (ctx) => {
      const [promise] = await ctx.createCallback({
        name: "signal",
        timeoutSeconds: 60,
      });
      return await promise;
    });

    const result1 = await runTick(durable, { client, input: {}, clock });
    const execId = result1.executionId!;
    const op = client.getOperations(execId).find((o) => o.name === "signal")!;

    const response = await client.callback(op.callback_token!, null);
    expect(response).toEqual({ ok: true });

    const result2 = await runTick(durable, {
      client,
      executionId: execId,
      input: {},
      clock,
    });
    expect(result2.done).toBe(true);
    expect(result2.result).toEqual({
      status: "delivered",
      value: null,
      at: new Date(clock.now()).toISOString(),
    });
  });

  it("no-timeout callback still resolves the bare payload", async () => {
    const clock = new MockClock();
    const client = new MemoryClient({ clock });

    const durable = defineDurable("cb-bare", async (ctx) => {
      const [promise] = await ctx.createCallback({ name: "plain" });
      return await promise;
    });

    const result1 = await runTick(durable, { client, input: {}, clock });
    const execId = result1.executionId!;
    const op = client.getOperations(execId).find((o) => o.name === "plain")!;
    expect(op.timeout_seconds).toBeNull();

    await client.callback(op.callback_token!, { x: 1 });

    const result2 = await runTick(durable, {
      client,
      executionId: execId,
      input: {},
      clock,
    });
    expect(result2.done).toBe(true);
    // No wrapper: a no-timeout call site resolves the bare payload.
    expect(result2.result).toEqual({ x: 1 });
  });
});

describe("Skewed Clock Guarantees", () => {
  const TEN_YEARS_MS = 10 * 365 * 24 * 60 * 60 * 1000;

  it("a context clock skewed far ahead cannot expire a callback", async () => {
    const clientClock = new MockClock();
    const skewedClock = new MockClock(clientClock.now() + TEN_YEARS_MS);
    const client = new MemoryClient({ clock: clientClock });

    const durable = defineDurable("skew-ahead", async (ctx) => {
      const [promise] = await ctx.createCallback({
        name: "approval",
        timeoutSeconds: 60,
      });
      return await promise;
    });

    const result1 = await runTick(durable, {
      client,
      input: {},
      clock: skewedClock,
    });
    expect(result1.done).toBe(false);
    const execId = result1.executionId!;
    const op = client.getOperations(execId).find((o) => o.name === "approval")!;

    // The deadline was stamped from the storage clock, not the SDK clock
    // sitting ten years ahead. Pre-v1, expires_at came from the SDK clock
    // and this row would already be a decade past its deadline.
    expect(op.timeout_seconds).toBe(60);
    expect(op.expires_at).toBe(
      new Date(clientClock.now() + 60_000).toISOString(),
    );

    const response = await client.callback(op.callback_token!, {
      approved: true,
    });
    expect(response).toEqual({ ok: true });

    const result2 = await runTick(durable, {
      client,
      executionId: execId,
      input: {},
      clock: skewedClock,
    });
    expect(result2.done).toBe(true);
    expect(result2.result).toEqual({
      status: "delivered",
      value: { approved: true },
      at: new Date(clientClock.now()).toISOString(),
    });
  });
});

describe("Wire Version Dispatch", () => {
  // A hand-rolled client whose checkout serves a fixed execution + operations.
  // Used by the data-corruption / no-echo tests that need to forge a journal
  // the in-process clients can't produce on their own.
  function fixtureClient({
    execution,
    operations = [],
    checkpoint,
    done = false,
  }: {
    execution: Execution;
    operations?: Operation[];
    checkpoint?: DurableClient["checkpoint"];
    done?: boolean;
  }): DurableClient {
    const unused = async () => {
      throw new Error("unused");
    };
    return {
      callbackBaseUrl: "memory://callbacks",
      create: unused,
      checkout: async () => ({
        leased: true,
        lease_token: "fixture-lease",
        execution: structuredClone(execution),
        operations: structuredClone(operations),
      }),
      checkpoint: checkpoint ?? unused,
      release: async () => ({ ok: true, done }),
      callback: unused,
    };
  }

  it("v0 execution: legacy advisory deadline — SDK-clock expires_at and never expires (sleep-forever pin)", async () => {
    const clock = new MockClock();
    const client = new MemoryClient({ clock, wireVersion: 0 });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const durable = defineDurable("v0-timeout-site", async (ctx) => {
        const [promise] = await ctx.createCallback({
          name: "approval",
          timeoutSeconds: 60,
        });
        return await promise;
      });

      const result1 = await runTick(durable, { client, input: {}, clock });
      expect(result1.done).toBe(false);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("wire v0"));
      const execId = result1.executionId!;
      const op = client
        .getOperations(execId)
        .find((o) => o.name === "approval")!;

      // Legacy wire: SDK-clock expires_at, no-timeout (null timeout_seconds) —
      // exactly the pre-v1 SDK.
      expect(op.expires_at).toBe(new Date(clock.now() + 60_000).toISOString());
      expect(op.timeout_seconds).toBeNull();

      clock.advance(61_000);

      // The no-timeout row is never lazily expired; a late POST gets the legacy
      // advisory refusal, the row stays pending, and the execution sleeps
      // until delivery or cancellation. (Bare-payload resolution on v0 is
      // pinned by the journal-fixture replay test below.)
      await expect(
        client.callback(op.callback_token!, { approved: true }),
      ).rejects.toBeInstanceOf(CallbackExpiredError);
      expect(op.status).toBe("pending");

      const result2 = await runTick(durable, {
        client,
        executionId: execId,
        input: {},
        clock,
      });
      expect(result2.done).toBe(false);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("v0 journal fixture: a timeoutSeconds callback replays as a delivered CallbackResult", async () => {
    // Legacy v0 journal (SDK-clock expires_at, no wire_version). v0 has no
    // server expiry, so a timeoutSeconds callback can only be delivered — it
    // replays as a delivered CallbackResult. (Bare no-timeout replay stays
    // byte-identical; pinned by the next test.)
    const wireVersion0CallbackExecution: Execution = {
      id: "0189aaaa-bbbb-7ccc-8ddd-eeeeffff0001",
      name: "v0-approval",
      status: "waiting",
      input: { requestId: "req-42" },
      created_at: "2023-11-14T22:13:20.000Z",
    };
    const wireVersion0CallbackOperations: Operation[] = [
      {
        id: "0189aaaa-bbbb-7ccc-8ddd-eeeeffff0002",
        execution_id: "0189aaaa-bbbb-7ccc-8ddd-eeeeffff0001",
        name: "approval",
        type: "callback",
        status: "completed",
        retry_count: 0,
        callback_token: "a1b2c3d4e5f60718293a4b",
        payload: { approved: true, approver: "ada@example.com" },
        expires_at: "2023-11-14T22:14:20.000Z",
        completed_at: "2023-11-14T22:13:50.000Z",
        created_at: "2023-11-14T22:13:20.000Z",
      },
    ];

    const client: DurableClient = {
      callbackBaseUrl: "memory://callbacks",
      create: async () => {
        throw new Error("fixture replay never creates");
      },
      checkout: async () => ({
        leased: true,
        lease_token: "fixture-lease",
        execution: structuredClone(wireVersion0CallbackExecution),
        operations: structuredClone(wireVersion0CallbackOperations),
      }),
      checkpoint: async () => {
        throw new Error("fixture replay never checkpoints");
      },
      release: async (_id, req) => ({
        ok: true,
        done: req.status === "completed" || req.status === "failed",
      }),
      callback: async () => {
        throw new Error("fixture replay never delivers");
      },
    };

    // The code shape the journal was recorded under: timeoutSeconds passed, so
    // the awaited value is a delivered CallbackResult (v0 never expires).
    const durable = defineDurable("v0-approval", async (ctx) => {
      const [promise] = await ctx.createCallback({
        name: "approval",
        timeoutSeconds: 60,
      });
      return await promise;
    });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await runTick(durable, {
        client,
        executionId: wireVersion0CallbackExecution.id,
        input: {},
      });

      expect(result.done).toBe(true);
      expect(result.error).toBeUndefined();
      expect(result.result).toEqual({
        status: "delivered",
        value: { approved: true, approver: "ada@example.com" },
        at: "2023-11-14T22:13:50.000Z",
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("v0 no-timeout callback resolves the bare payload (byte-identical legacy)", async () => {
    const clock = new MockClock();
    const client = new MemoryClient({ clock, wireVersion: 0 });
    const durable = defineDurable("v0-bare-callback", async (ctx) => {
      const [promise] = await ctx.createCallback({ name: "approval" });
      return await promise;
    });

    const result1 = await runTick(durable, { client, input: {}, clock });
    const execId = result1.executionId!;
    const op = client.getOperations(execId).find((o) => o.name === "approval")!;
    expect(op.timeout_seconds).toBeNull();

    await client.callback(op.callback_token!, { approved: true });
    const result2 = await runTick(durable, {
      client,
      executionId: execId,
      input: {},
      clock,
    });
    expect(result2.done).toBe(true);
    expect(result2.result).toEqual({ approved: true });
  });

  it("divergence: changed timeoutSeconds on replay warns and the journal wins", async () => {
    const clock = new MockClock();
    const client = new MemoryClient({ clock });

    const original = defineDurable("cb-divergence", async (ctx) => {
      const [promise] = await ctx.createCallback({
        name: "approval",
        timeoutSeconds: 60,
      });
      return await promise;
    });

    const result1 = await runTick(original, { client, input: {}, clock });
    const execId = result1.executionId!;
    const expiresAt = new Date(clock.now() + 60_000).toISOString();

    // The durable code changes between ticks: the deadline becomes 3600s.
    const edited = defineDurable("cb-divergence", async (ctx) => {
      const [promise] = await ctx.createCallback({
        name: "approval",
        timeoutSeconds: 3600,
      });
      return await promise;
    });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result2 = await runTick(edited, {
        client,
        executionId: execId,
        input: {},
        clock,
      });
      expect(result2.done).toBe(false);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("journaled deadline wins"),
      );
    } finally {
      warnSpy.mockRestore();
    }

    // The journaled 60s deadline governs, not the edited 3600s.
    clock.advance(61_000);
    const result3 = await runTick(edited, {
      client,
      executionId: execId,
      input: {},
      clock,
    });
    expect(result3.done).toBe(true);
    expect(result3.result).toEqual({ status: "expired", at: expiresAt });
  });

  it("dropping timeoutSeconds after the row expired replays the journaled expiry and warns", async () => {
    const clock = new MockClock();
    const client = new MemoryClient({ clock });

    const original = defineDurable("cb-drop-timeout", async (ctx) => {
      const [promise] = await ctx.createCallback({
        name: "approval",
        timeoutSeconds: 60,
      });
      return await promise;
    });

    const result1 = await runTick(original, { client, input: {}, clock });
    const execId = result1.executionId!;
    const expiresAt = client
      .getOperations(execId)
      .find((o) => o.name === "approval")!.expires_at;
    clock.advance(61_000);

    // The durable code changes between ticks: the deadline is removed. Replay
    // is journal-derived, so the journaled expiry wins — the awaited value is
    // the expired CallbackResult, not a throw or a bare payload, even though
    // the edited call site statically expects bare. Warns on divergence.
    const edited = defineDurable("cb-drop-timeout", async (ctx) => {
      const [promise] = await ctx.createCallback({ name: "approval" });
      return await promise;
    });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result2 = await runTick(edited, {
        client,
        executionId: execId,
        input: {},
        clock,
      });
      expect(result2.done).toBe(true);
      expect(result2.error).toBeUndefined();
      expect(result2.result).toEqual({ status: "expired", at: expiresAt });
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("journaled deadline wins"),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("dropping timeoutSeconds after a row with a deadline was delivered replays the journaled CallbackResult and warns", async () => {
    const clock = new MockClock();
    const client = new MemoryClient({ clock });

    const original = defineDurable("cb-drop-after-deliver", async (ctx) => {
      const [promise] = await ctx.createCallback({
        name: "approval",
        timeoutSeconds: 60,
      });
      return await promise;
    });

    const result1 = await runTick(original, { client, input: {}, clock });
    const execId = result1.executionId!;
    const op = client.getOperations(execId).find((o) => o.name === "approval")!;
    expect(op.timeout_seconds).toBe(60);

    // Deliver on time: the row is now completed with a journaled payload.
    await client.callback(op.callback_token!, { approved: true });

    // The durable code changes between ticks: the deadline is removed. Replay
    // is journal-derived, so the row's journaled timeout_seconds wins — the
    // awaited value is the delivered CallbackResult, not a bare payload, even
    // though the edited call site statically expects bare. Warns on divergence.
    const edited = defineDurable("cb-drop-after-deliver", async (ctx) => {
      const [promise] = await ctx.createCallback({ name: "approval" });
      return await promise;
    });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result2 = await runTick(edited, {
        client,
        executionId: execId,
        input: {},
        clock,
      });
      expect(result2.done).toBe(true);
      expect(result2.result).toEqual({
        status: "delivered",
        value: { approved: true },
        at: new Date(clock.now()).toISOString(),
      });
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("journaled deadline wins"),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("adding timeoutSeconds over a no-timeout journal row warns and the row still cannot expire", async () => {
    const clock = new MockClock();
    const client = new MemoryClient({ clock });

    const original = defineDurable("cb-add-timeout", async (ctx) => {
      const [promise] = await ctx.createCallback({ name: "approval" });
      return await promise;
    });

    const result1 = await runTick(original, { client, input: {}, clock });
    const execId = result1.executionId!;
    const op = client.getOperations(execId).find((o) => o.name === "approval")!;
    expect(op.timeout_seconds).toBeNull();

    // The durable code changes between ticks: a 60s deadline is added. Replay
    // is journal-derived, so the journaled no-timeout row wins — the row never
    // expires (the added deadline is ignored) and the awaited value stays the
    // bare payload, even though the edited call site statically expects a
    // CallbackResult.
    const edited = defineDurable("cb-add-timeout", async (ctx) => {
      const [promise] = await ctx.createCallback({
        name: "approval",
        timeoutSeconds: 60,
      });
      return await promise;
    });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      clock.advance(61_000);
      const result2 = await runTick(edited, {
        client,
        executionId: execId,
        input: {},
        clock,
      });
      expect(result2.done).toBe(false);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("journaled deadline wins"),
      );
    } finally {
      warnSpy.mockRestore();
    }

    await client.callback(op.callback_token!, { ok: true });

    const result3 = await runTick(edited, {
      client,
      executionId: execId,
      input: {},
      clock,
    });
    expect(result3.done).toBe(true);
    expect(result3.result).toEqual({ ok: true });
  });

  it("v0 replay of an impossible expired row throws instead of hanging", async () => {
    // An expired row can only be journaled under the v1 timeout path; serving one on
    // an execution without a wire version means the journal and the
    // version disagree (e.g. a server bug echoing wire_version 0).
    const execution: Execution = {
      id: "exec-corrupt",
      name: "v0-corrupt",
      status: "waiting",
      input: {},
      created_at: "2023-11-14T22:13:20.000Z",
    };
    const operations: Operation[] = [
      {
        id: "op-corrupt",
        execution_id: "exec-corrupt",
        name: "approval",
        type: "callback",
        status: "expired",
        retry_count: 0,
        callback_token: "corrupt-token",
        expires_at: "2023-11-14T22:14:20.000Z",
        created_at: "2023-11-14T22:13:20.000Z",
      },
    ];
    const client = fixtureClient({ execution, operations, done: true });

    const durable = defineDurable("v0-corrupt", async (ctx) => {
      const [promise] = await ctx.createCallback({
        name: "approval",
        timeoutSeconds: 60,
      });
      return await promise;
    });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await runTick(durable, {
        client,
        executionId: "exec-corrupt",
        input: {},
      });
      expect(result.done).toBe(true);
      expect(result.error?.message).toMatch(/wire v0/);
      expect(result.error?.message).toMatch(/data corruption/);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("v1 checkpoint response missing callback_token fails loudly", async () => {
    const execution: Execution = {
      id: "exec-no-token",
      name: "v1-no-token",
      status: "running",
      input: {},
      wire_version: 1,
      created_at: "2023-11-14T22:13:20.000Z",
    };
    // Checkpoint echoes a row with no callback_token — the failure under test.
    const client = fixtureClient({
      execution,
      done: true,
      checkpoint: async (_id, req) => ({
        ok: true,
        operation: {
          id: "op-no-token",
          execution_id: "exec-no-token",
          name: req.operation.name,
          type: req.operation.type,
          status: req.operation.status,
          retry_count: 0,
          timeout_seconds: req.operation.timeout_seconds,
          created_at: "2023-11-14T22:13:20.000Z",
        },
      }),
    });

    const durable = defineDurable("v1-no-token", async (ctx) => {
      const [promise] = await ctx.createCallback({
        name: "approval",
        timeoutSeconds: 60,
      });
      return await promise;
    });

    const result = await runTick(durable, {
      client,
      executionId: "exec-no-token",
      input: {},
    });
    expect(result.done).toBe(true);
    expect(result.error?.message).toMatch(/missing callback_token/);
  });

  it("a checkout response that doesn't echo timeout_seconds is no opinion, not divergence", async () => {
    // An absent key (server not echoing the column) must not warn on
    // every replay tick; only an explicit value (or null = no-timeout) that
    // disagrees with the code is a divergence.
    const execution: Execution = {
      id: "exec-no-echo",
      name: "v1-no-echo",
      status: "waiting",
      input: {},
      wire_version: 1,
      created_at: "2023-11-14T22:13:20.000Z",
    };
    const operations: Operation[] = [
      {
        id: "op-no-echo",
        execution_id: "exec-no-echo",
        name: "approval",
        type: "callback",
        status: "pending",
        retry_count: 0,
        callback_token: "no-echo-token",
        expires_at: "2023-11-14T22:14:20.000Z",
        created_at: "2023-11-14T22:13:20.000Z",
      },
    ];
    const client = fixtureClient({ execution, operations });

    const durable = defineDurable("v1-no-echo", async (ctx) => {
      const [promise] = await ctx.createCallback({
        name: "approval",
        timeoutSeconds: 60,
      });
      return await promise;
    });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await runTick(durable, {
        client,
        executionId: "exec-no-echo",
        input: {},
      });
      expect(result.done).toBe(false);
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("CallbackResult shape pin", () => {
  it("matches the spelled-out union mirrored in zapier-sdk's define surface", () => {
    // zapier-durable owns the canonical definition; zapier-sdk's
    // define/types.ts hand-mirrors it to stay dependency-free. Each
    // package pins its copy against the same spelled-out union, so either
    // side drifting breaks its own pin loudly (see the twin assertion in
    // packages/zapier-sdk/src/define/define-types.test.ts).
    expectTypeOf<CallbackResult<{ ok: boolean }>>().toEqualTypeOf<
      | { status: "delivered"; value: { ok: boolean }; at: string }
      | { status: "expired"; at: string }
    >();
  });
});

describe("Wire version mismatch (production path)", () => {
  it("surfaces a checkout-thrown WireVersionMismatchError out of runTick", async () => {
    // Triggerable only against a future server (execution version > this
    // SDK's max), where the REST client maps the checkout 426 to this
    // typed error. Like LeaseConflictError, checkout happens before the
    // run's try/catch, so it propagates raw out of runTick rather than
    // being captured as a failed-tick result — the harness must treat it
    // as terminal, not retry it as lease contention.
    const client = new MemoryClient();
    const { id } = await client.create({ name: "ver", input: {} });
    vi.spyOn(client, "checkout").mockRejectedValueOnce(
      new WireVersionMismatchError(id),
    );

    const durable = defineDurable("ver", async () => "unreachable");

    await expect(
      runTick(durable, { client, executionId: id, input: {} }),
    ).rejects.toBeInstanceOf(WireVersionMismatchError);
  });
});

describe("Uncaught error reporting", () => {
  it("serializes the full underlying cause when a step exhausts uncaught", async () => {
    const client = new MemoryClient();
    const durable = defineDurable("exhaust-uncaught", async (ctx) => {
      await ctx.step({
        name: "always-fails",
        maxAttempts: 1,
        run: async () => {
          const cause = new TypeError("rate limited") as TypeError & {
            statusCode?: number;
          };
          cause.statusCode = 429;
          throw cause;
        },
      });
    });

    const result = await runTick(durable, { client, input: {} });
    // A failed release is terminal.
    expect(result.done).toBe(true);

    // The execution's released error carries the StepExhaustedError wrapper
    // plus the full underlying cause for the host to report on.
    const released = client.getExecution(result.executionId!)?.error as Record<
      string,
      unknown
    >;
    expect(released.name).toBe("StepExhaustedError");
    const cause = released.cause as Record<string, unknown>;
    expect(cause.name).toBe("TypeError");
    expect(cause.message).toBe("rate limited");
    expect(cause.statusCode).toBe(429);
    expect(typeof cause.stack).toBe("string");

    // The exhausted operation journals the same full underlying error.
    const opError = client
      .getOperations(result.executionId!)
      .find((op) => op.name === "always-fails")?.error as Record<
      string,
      unknown
    >;
    expect(opError.name).toBe("TypeError");
    expect(opError.message).toBe("rate limited");
    expect(opError.statusCode).toBe(429);
    expect(typeof opError.stack).toBe("string");
  });

  it("inspects with the underlying cause chained for top-level reporting", async () => {
    const client = new MemoryClient();
    const durable = defineDurable("exhaust-inspect", async (ctx) => {
      await ctx.step({
        name: "always-fails",
        maxAttempts: 1,
        run: async () => {
          const cause = new TypeError("rate limited") as TypeError & {
            statusCode?: number;
          };
          cause.statusCode = 429;
          throw cause;
        },
      });
    });

    const result = await runTick(durable, { client, input: {} });
    expect(result.done).toBe(true);

    // result.error is the StepExhaustedError that propagated uncaught out of
    // the workflow. The string a host prints for it (util.inspect / Node's
    // default uncaught formatting) must surface the underlying cause, its
    // message, its own properties, and its stack.
    const printed = inspect(result.error);
    expect(printed).toContain("exhausted all retry attempts");
    expect(printed).toContain("[cause]");
    expect(printed).toContain("TypeError");
    expect(printed).toContain("rate limited");
    expect(printed).toContain("statusCode");
    expect(printed).toMatch(/\n\s+at /); // a stack frame from the cause
  });
});

// RestClient throws RequestOutcomeUnknownError when a request runs out of
// retriable attempts. The server may have committed the write before the
// response was lost, so the tick must stop without writing anything else:
// no failed checkpoint over a saved result, no release. A later tick, after
// the lease expires, replays whatever the server actually saved.
describe("Unknown request outcome", () => {
  /** Applies each write to the server, then loses the response when told to. */
  function lossyClient(
    loseResponse: (kind: string, status: string) => boolean,
  ) {
    const server = new MemoryClient();
    const calls: string[] = [];
    const client: DurableClient = Object.assign(Object.create(server), {
      async checkpoint(
        id: string,
        req: Parameters<DurableClient["checkpoint"]>[1],
      ) {
        calls.push(`checkpoint ${req.operation.name} ${req.operation.status}`);
        const res = await server.checkpoint(id, req);
        if (loseResponse("checkpoint", req.operation.status)) {
          throw new RequestOutcomeUnknownError("checkpoint", 3, "timeout");
        }
        return res;
      },
      async release(id: string, req: Parameters<DurableClient["release"]>[1]) {
        calls.push(`release ${req.status}`);
        const res = await server.release(id, req);
        if (loseResponse("release", req.status)) {
          throw new RequestOutcomeUnknownError("release", 3, "timeout");
        }
        return res;
      },
    });
    return { server, client, calls };
  }

  async function journal(server: MemoryClient, executionId: string) {
    const checkout = await server.checkout(executionId);
    if (!checkout.leased) throw new Error("expected to lease the execution");
    const { operations, execution } = checkout;
    return {
      status: execution.status,
      ops: operations.map((op) => [op.name, op.status, op.result]),
    };
  }

  it("ends the tick without overwriting a step result the server saved", async () => {
    let lose = true;
    const { server, client, calls } = lossyClient((kind, status) => {
      const hit = lose && kind === "checkpoint" && status === "completed";
      if (hit) lose = false;
      return hit;
    });
    let bodyRuns = 0;
    const durable = defineDurable("charge", async (ctx) =>
      ctx.step({
        name: "charge",
        maxAttempts: 1,
        run: async () => {
          bodyRuns++;
          return "ch_123";
        },
      }),
    );

    const created = await server.create({ name: "charge", input: {} });
    await expect(
      runTick(durable, { client, executionId: created.id }),
    ).rejects.toBeInstanceOf(RequestOutcomeUnknownError);

    expect(calls).toEqual(["checkpoint charge completed"]);
    expect(await journal(server, created.id)).toEqual({
      status: "running",
      ops: [["charge", "completed", "ch_123"]],
    });

    // The next tick replays the saved result instead of rerunning the body.
    const next = await runTick(durable, { client, executionId: created.id });
    expect(next).toMatchObject({ done: true, result: "ch_123" });
    expect(bodyRuns).toBe(1);
  });

  it("stops user code that catches the unknown outcome from writing more", async () => {
    let lose = true;
    const { server, client, calls } = lossyClient((kind, status) => {
      const hit = lose && kind === "checkpoint" && status === "completed";
      if (hit) lose = false;
      return hit;
    });
    const durable = defineDurable("swallow", async (ctx) => {
      try {
        await ctx.step("first", async () => "a");
      } catch {
        // user code swallows the error and keeps going
      }
      return ctx.step("second", async () => "b");
    });

    const created = await server.create({ name: "swallow", input: {} });
    await expect(
      runTick(durable, { client, executionId: created.id }),
    ).rejects.toBeInstanceOf(RequestOutcomeUnknownError);

    expect(calls).toEqual(["checkpoint first completed"]);
  });

  it("does not fail the execution when user code replaces the unknown outcome with its own error", async () => {
    let lose = true;
    const { server, client, calls } = lossyClient((kind, status) => {
      const hit = lose && kind === "checkpoint" && status === "completed";
      if (hit) lose = false;
      return hit;
    });
    const durable = defineDurable("rethrow", async (ctx) => {
      try {
        return await ctx.step("charge", async () => "ch_123");
      } catch {
        throw new Error("charge failed");
      }
    });

    const created = await server.create({ name: "rethrow", input: {} });
    await expect(
      runTick(durable, { client, executionId: created.id }),
    ).rejects.toBeInstanceOf(RequestOutcomeUnknownError);

    expect(calls).toEqual(["checkpoint charge completed"]);
    expect(await journal(server, created.id)).toEqual({
      status: "running",
      ops: [["charge", "completed", "ch_123"]],
    });
  });

  it("stops user code that catches a lease conflict from writing more", async () => {
    // With the lease expired but not yet taken over, the server rejects
    // checkpoints (409) and still accepts a release whose token matches.
    const server = new MemoryClient();
    const calls: string[] = [];
    let executionId = "";
    const client: DurableClient = Object.assign(Object.create(server), {
      async checkpoint(
        id: string,
        req: Parameters<DurableClient["checkpoint"]>[1],
      ) {
        calls.push(`checkpoint ${req.operation.name} ${req.operation.status}`);
        if (req.operation.name === "charge") {
          throw new LeaseConflictError(executionId);
        }
        return server.checkpoint(id, req);
      },
      async release(id: string, req: Parameters<DurableClient["release"]>[1]) {
        calls.push(`release ${req.status}`);
        return server.release(id, req);
      },
    });
    const durable = defineDurable("swallow-conflict", async (ctx) => {
      const [charged] = await Promise.allSettled([
        ctx.step("charge", async () => "ch_123"),
      ]);
      return ctx.step("receipt", async () => charged.status);
    });

    const created = await server.create({
      name: "swallow-conflict",
      input: {},
    });
    executionId = created.id;
    await expect(
      runTick(durable, { client, executionId }),
    ).rejects.toBeInstanceOf(LeaseConflictError);

    expect(calls).toEqual(["checkpoint charge completed"]);
  });

  it("ends the tick without a release when the unknown-outcome error comes from another copy of the package", async () => {
    // Each package entry point bundles its own copy of errors.ts, so a
    // RestClient built from "@zapier/zapier-durable" throws a class that the
    // runner from "@zapier/zapier-durable/runner" did not define.
    vi.resetModules();
    const other = await import("./errors");
    expect(other.RequestOutcomeUnknownError).not.toBe(
      RequestOutcomeUnknownError,
    );
    const server = new MemoryClient();
    const calls: string[] = [];
    const client: DurableClient = Object.assign(Object.create(server), {
      async checkpoint(
        _id: string,
        req: Parameters<DurableClient["checkpoint"]>[1],
      ) {
        calls.push(`checkpoint ${req.operation.name} ${req.operation.status}`);
        throw new other.RequestOutcomeUnknownError("checkpoint", 3, "timeout");
      },
      async release(id: string, req: Parameters<DurableClient["release"]>[1]) {
        calls.push(`release ${req.status}`);
        return server.release(id, req);
      },
    });
    const durable = defineDurable("other-copy", async (ctx) => {
      return ctx.step("charge", async () => "ch_123");
    });

    const created = await server.create({ name: "other-copy", input: {} });
    await expect(
      runTick(durable, { client, executionId: created.id }),
    ).rejects.toBeInstanceOf(RequestOutcomeUnknownError);

    expect(calls).toEqual(["checkpoint charge completed"]);
  });

  it("does not turn an unknown completion into a failed release", async () => {
    const { server, client, calls } = lossyClient(
      (kind, status) => kind === "release" && status === "completed",
    );
    const durable = defineDurable("finish", async () => "done");

    const created = await server.create({ name: "finish", input: {} });
    await expect(
      runTick(durable, { client, executionId: created.id }),
    ).rejects.toBeInstanceOf(RequestOutcomeUnknownError);

    expect(calls).toEqual(["release completed"]);
  });
});

// RestClient throws DeferredReadUnavailableError when the stored result of a
// completed step cannot be read for a reason that may pass. The result may be
// readable minutes later, so the tick must stop without a release: a failed
// release would end an execution the next tick can continue. User code that
// catches the error must not start or save anything either, because it would
// be on a branch the execution did not take when the result was readable.
describe("Stored result that cannot be read", () => {
  function storedStep(name: string): Operation {
    return {
      id: `op-${name}`,
      execution_id: "exec-1",
      name,
      type: "step",
      status: "completed",
      // No presigned block, so the resolver goes straight to fetchDeferred.
      result: "zd-ext:v1:fake.sentinel",
      retry_count: 0,
      created_at: new Date().toISOString(),
    };
  }

  function unavailable(operationId: string): DeferredReadUnavailableError {
    return new DeferredReadUnavailableError({
      executionId: "exec-1",
      operationId,
      attempts: 3,
      lastError: '{"error":"bad_gateway"}',
    });
  }

  /** A server whose journal is `operations`, recording every write it gets. */
  function journalClient(
    operations: Operation[],
    fetchDeferred: NonNullable<DurableClient["fetchDeferred"]>,
  ) {
    const calls: string[] = [];
    const execution: Execution = {
      id: "exec-1",
      name: "stored",
      status: "running",
      input: {},
      created_at: new Date().toISOString(),
    };
    const client: DurableClient = {
      callbackBaseUrl: "memory://callbacks",
      create: async () => ({
        id: execution.id,
        name: execution.name,
        status: "running",
        created_at: execution.created_at,
      }),
      checkout: async () => ({
        leased: true,
        lease_token: "lease-1",
        execution,
        operations,
      }),
      checkpoint: async (_id, req) => {
        calls.push(`checkpoint ${req.operation.name} ${req.operation.status}`);
        return {
          ok: true,
          operation: {
            ...req.operation,
            id: `op-${req.operation.name}`,
            execution_id: execution.id,
            retry_count: req.operation.retry_count ?? 0,
            created_at: execution.created_at,
          },
        };
      },
      release: async (_id, req) => {
        calls.push(`release ${req.status}`);
        return { ok: true, done: req.status !== "waiting" };
      },
      callback: async () => ({ ok: true }),
      fetchDeferred,
    };
    return { client, calls };
  }

  it("ends the tick without a release", async () => {
    const { client, calls } = journalClient([storedStep("load")], async () => {
      throw unavailable("op-load");
    });
    const durable = defineDurable("stored", async (ctx) =>
      ctx.step("load", async () => "should-not-run"),
    );

    const error = await runTick(durable, {
      client,
      executionId: "exec-1",
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DeferredReadUnavailableError);
    expect((error as Error).name).toBe("DeferredReadUnavailableError");
    expect(calls).toEqual([]);
  });

  it("reads the result again on the next tick", async () => {
    let reads = 0;
    const { client, calls } = journalClient([storedStep("load")], async () => {
      if (++reads === 1) throw unavailable("op-load");
      return { fields: { result: { rows: 3 } } };
    });
    const durable = defineDurable("stored", async (ctx) =>
      ctx.step("load", async () => "should-not-run"),
    );

    await expect(
      runTick(durable, { client, executionId: "exec-1" }),
    ).rejects.toBeInstanceOf(DeferredReadUnavailableError);
    const next = await runTick(durable, { client, executionId: "exec-1" });

    expect(next).toMatchObject({ done: true, result: { rows: 3 } });
    expect(calls).toEqual(["release completed"]);
  });

  it("stops user code that catches the read error from starting a new step", async () => {
    const { client, calls } = journalClient([storedStep("load")], async () => {
      throw unavailable("op-load");
    });
    let fallbackRuns = 0;
    const durable = defineDurable("swallow", async (ctx) => {
      let rows: unknown;
      try {
        rows = await ctx.step("load", async () => "should-not-run");
      } catch {
        // user code swallows the error and takes another branch
      }
      return ctx.step("fallback", async () => {
        fallbackRuns++;
        return rows ?? "none";
      });
    });

    await expect(
      runTick(durable, { client, executionId: "exec-1" }),
    ).rejects.toBeInstanceOf(DeferredReadUnavailableError);

    expect(fallbackRuns).toBe(0);
    expect(calls).toEqual([]);
  });

  it("does not complete the execution when user code catches the read error and returns", async () => {
    const { client, calls } = journalClient([storedStep("load")], async () => {
      throw unavailable("op-load");
    });
    const durable = defineDurable("default", async (ctx) => {
      try {
        return await ctx.step("load", async () => "should-not-run");
      } catch {
        return "default";
      }
    });

    await expect(
      runTick(durable, { client, executionId: "exec-1" }),
    ).rejects.toBeInstanceOf(DeferredReadUnavailableError);

    expect(calls).toEqual([]);
  });

  it("does not fail the execution when user code replaces the read error with its own", async () => {
    const { client, calls } = journalClient([storedStep("load")], async () => {
      throw unavailable("op-load");
    });
    const durable = defineDurable("rethrow", async (ctx) => {
      try {
        return await ctx.step("load", async () => "should-not-run");
      } catch {
        throw new Error("load failed");
      }
    });

    await expect(
      runTick(durable, { client, executionId: "exec-1" }),
    ).rejects.toBeInstanceOf(DeferredReadUnavailableError);

    expect(calls).toEqual([]);
  });

  it("does not release as waiting when user code catches the read error and suspends", async () => {
    const pendingCallback: Operation = {
      id: "op-approval",
      execution_id: "exec-1",
      name: "approval",
      type: "callback",
      status: "pending",
      callback_token: "tok-approval",
      retry_count: 0,
      created_at: new Date().toISOString(),
    };
    const { client, calls } = journalClient(
      [pendingCallback, storedStep("load")],
      async () => {
        throw unavailable("op-load");
      },
    );
    const durable = defineDurable("suspend", async (ctx) => {
      const [approval] = await ctx.createCallback("approval");
      await ctx.step("load", async () => "should-not-run").catch(() => {});
      // The callback is still pending, so the tick goes dormant here.
      await approval;
      return "unreached";
    });

    await expect(
      runTick(durable, { client, executionId: "exec-1", settleDelayMs: 10 }),
    ).rejects.toBeInstanceOf(DeferredReadUnavailableError);

    expect(calls).toEqual([]);
  });

  it("does not save a step that was running when the read failed", async () => {
    let failRead: (error: Error) => void = () => {};
    const { client, calls } = journalClient(
      [storedStep("load")],
      () =>
        new Promise<never>((_resolve, reject) => {
          failRead = reject;
        }),
    );
    const durable = defineDurable("parallel", async (ctx) => {
      const settled = await Promise.allSettled([
        ctx.step("load", async () => "should-not-run"),
        ctx.step("charge", async () => {
          // The read fails while this step's body is still running.
          failRead(unavailable("op-load"));
          await new Promise((resolve) => setTimeout(resolve, 5));
          return "ch_123";
        }),
      ]);
      return settled.map((outcome) => outcome.status);
    });

    await expect(
      runTick(durable, { client, executionId: "exec-1" }),
    ).rejects.toBeInstanceOf(DeferredReadUnavailableError);

    expect(calls).toEqual([]);
  });

  it("stops user code that catches the read error from starting a wait or a callback", async () => {
    const { client, calls } = journalClient([storedStep("load")], async () => {
      throw unavailable("op-load");
    });
    const started: string[] = [];
    let waitError: unknown;
    const durable = defineDurable("swallow-suspend", async (ctx) => {
      await ctx.step("load", async () => "should-not-run").catch(() => {});
      try {
        ctx.wait("pause", 60);
        started.push("wait");
      } catch (error) {
        waitError = error;
      }
      await ctx.createCallback("approval");
      started.push("callback");
    });

    await expect(
      runTick(durable, { client, executionId: "exec-1" }),
    ).rejects.toBeInstanceOf(DeferredReadUnavailableError);

    expect(waitError).toBeInstanceOf(DeferredReadUnavailableError);
    expect(started).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("ends the tick when a step that was running fails and user code then suspends", async () => {
    const pendingCallback: Operation = {
      id: "op-approval",
      execution_id: "exec-1",
      name: "approval",
      type: "callback",
      status: "pending",
      callback_token: "tok-approval",
      retry_count: 0,
      created_at: new Date().toISOString(),
    };
    const { client, calls } = journalClient(
      [pendingCallback, storedStep("load")],
      async () => {
        throw unavailable("op-load");
      },
    );
    const durable = defineDurable("parallel-failure", async (ctx) => {
      const [approval] = await ctx.createCallback("approval");
      await Promise.allSettled([
        ctx.step("load", async () => "should-not-run"),
        ctx.step("flaky", async () => {
          // Fails after the read has failed, so its failure cannot be saved.
          await new Promise((resolve) => setTimeout(resolve, 5));
          throw new Error("boom");
        }),
      ]);
      await approval;
      return "unreached";
    });

    await expect(
      runTick(durable, { client, executionId: "exec-1", settleDelayMs: 10 }),
    ).rejects.toBeInstanceOf(DeferredReadUnavailableError);

    expect(calls).toEqual([]);
  });

  it("ends the tick without a release when the read error comes from another copy of the package", async () => {
    // Each package entry point bundles its own copy of errors.ts, so a
    // RestClient built from "@zapier/zapier-durable" throws a class that the
    // runner from "@zapier/zapier-durable/runner" did not define.
    vi.resetModules();
    const other = await import("./errors");
    expect(other.DeferredReadUnavailableError).not.toBe(
      DeferredReadUnavailableError,
    );
    const { client, calls } = journalClient([storedStep("load")], async () => {
      throw new other.DeferredReadUnavailableError({
        executionId: "exec-1",
        operationId: "op-load",
        attempts: 3,
        lastError: "timeout",
      });
    });
    const durable = defineDurable("other-copy", async (ctx) => {
      await ctx.step("load", async () => "should-not-run").catch(() => {});
      return "default";
    });

    await expect(
      runTick(durable, { client, executionId: "exec-1" }),
    ).rejects.toBeInstanceOf(DeferredReadUnavailableError);

    expect(calls).toEqual([]);
  });

  it("still fails the execution on a read error that will not pass", async () => {
    const { client, calls } = journalClient([storedStep("load")], async () => {
      throw new Error('fetchDeferred failed: {"error":"unprocessable"}');
    });
    const durable = defineDurable("terminal", async (ctx) =>
      ctx.step("load", async () => "should-not-run"),
    );

    const result = await runTick(durable, { client, executionId: "exec-1" });

    expect(result.error?.message).toMatch(/unprocessable/);
    expect(calls).toEqual(["release failed"]);
  });

  it("fails the execution when user code catches a read error that is not one of the named classes", async () => {
    const { client, calls } = journalClient([storedStep("load")], async () => {
      throw new Error("fetchDeferred failed: 400");
    });
    let fallbackRuns = 0;
    const durable = defineDurable("swallow-plain", async (ctx) => {
      try {
        await ctx.step("load", async () => "should-not-run");
      } catch {
        // user code swallows the error and takes another branch
      }
      return ctx.step("fallback", async () => {
        fallbackRuns++;
        return "none";
      });
    });

    const result = await runTick(durable, { client, executionId: "exec-1" });

    expect(result.error?.message).toMatch(/fetchDeferred failed: 400/);
    expect(fallbackRuns).toBe(0);
    expect(calls).toEqual(["release failed"]);
  });

  // A missing or corrupt result will not come back, so the execution fails
  // with that error. User code that catches it must not carry on: it would
  // be on a branch the execution did not take when the result was readable.
  it.each([
    [
      "ResultNotFoundError",
      () => new ResultNotFoundError("missing", { operationId: "op-load" }),
    ],
    [
      "ResultCorruptError",
      () =>
        new ResultCorruptError("bad bundle", {
          kind: "decompress_error",
          operationId: "op-load",
        }),
    ],
  ])(
    "fails the execution with a %s that user code caught before starting a new step",
    async (name, makeError) => {
      const readError = makeError();
      const { client, calls } = journalClient(
        [storedStep("load")],
        async () => {
          throw readError;
        },
      );
      const release = vi.spyOn(client, "release");
      let fallbackRuns = 0;
      const durable = defineDurable("swallow", async (ctx) => {
        try {
          await ctx.step("load", async () => "should-not-run");
        } catch {
          // user code swallows the error and takes another branch
        }
        return ctx.step("fallback", async () => {
          fallbackRuns++;
          return "none";
        });
      });

      const result = await runTick(durable, { client, executionId: "exec-1" });

      expect(result.error).toBe(readError);
      expect(fallbackRuns).toBe(0);
      expect(calls).toEqual(["release failed"]);
      expect(release).toHaveBeenCalledWith(
        "exec-1",
        expect.objectContaining({
          status: "failed",
          error: expect.objectContaining({ name }),
        }),
      );
    },
  );

  it("fails the execution when user code catches a missing result and returns", async () => {
    const readError = new ResultNotFoundError("missing");
    const { client, calls } = journalClient([storedStep("load")], async () => {
      throw readError;
    });
    const durable = defineDurable("default", async (ctx) => {
      try {
        return await ctx.step("load", async () => "should-not-run");
      } catch {
        return "default";
      }
    });

    const result = await runTick(durable, { client, executionId: "exec-1" });

    expect(result.error).toBe(readError);
    expect(result.result).toBeUndefined();
    expect(calls).toEqual(["release failed"]);
  });

  it("fails the execution with the missing result when user code replaces it with its own error", async () => {
    const readError = new ResultNotFoundError("missing");
    const { client, calls } = journalClient([storedStep("load")], async () => {
      throw readError;
    });
    const durable = defineDurable("rethrow", async (ctx) => {
      try {
        return await ctx.step("load", async () => "should-not-run");
      } catch {
        throw new Error("load failed");
      }
    });

    const result = await runTick(durable, { client, executionId: "exec-1" });

    expect(result.error).toBe(readError);
    expect(calls).toEqual(["release failed"]);
  });

  it("fails the execution when the stored bundle lacks the result and user code catches that", async () => {
    const { client, calls } = journalClient([storedStep("load")], async () => ({
      fields: {},
    }));
    const durable = defineDurable("missing-field", async (ctx) => {
      await ctx.step("load", async () => "should-not-run").catch(() => {});
      return ctx.step("fallback", async () => "none");
    });

    const result = await runTick(durable, { client, executionId: "exec-1" });

    expect(result.error).toBeInstanceOf(ResultCorruptError);
    expect(calls).toEqual(["release failed"]);
  });

  it("fails the execution on a missing result thrown by another copy of the package", async () => {
    // RestClient throws ResultNotFoundError on a 404, and it can come from
    // another entry point's copy of errors.ts.
    vi.resetModules();
    const other = await import("./errors");
    expect(other.ResultNotFoundError).not.toBe(ResultNotFoundError);
    const { client, calls } = journalClient([storedStep("load")], async () => {
      throw new other.ResultNotFoundError("missing");
    });
    const durable = defineDurable("other-copy", async (ctx) => {
      await ctx.step("load", async () => "should-not-run").catch(() => {});
      return "default";
    });

    const result = await runTick(durable, { client, executionId: "exec-1" });

    expect(result.error).toBeInstanceOf(ResultNotFoundError);
    expect(calls).toEqual(["release failed"]);
  });
});
