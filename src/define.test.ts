import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  afterEach,
  beforeEach,
  describe,
  it,
  expect,
  expectTypeOf,
  vi,
} from "vitest";
import { z } from "zod";
import { configureDurable, resetConfig } from "./config";
import { defineDurable } from "./define";
import type { SchemaLike } from "./index";
import { MemoryClient } from "./clients/memory";
import { MockClock } from "./test-helpers/mock-clock";

describe("durable call options", () => {
  it("starts one execution when the same idempotency key is replayed", async () => {
    const client = new MemoryClient();
    const runs = vi.fn(async () => "done");
    const durable = defineDurable("reply", runs);
    const opts = {
      client,
      inbox: "slack-replies",
      idempotencyKey: "message-1",
    };

    const first = await durable({ text: "hello" }, opts);
    const second = await durable({ text: "hello" }, opts);

    expect(second.executionId).toBe(first.executionId);
    expect(second.result).toBe("done");
  });

  it("maps leaseToken onto the wire field when resuming", async () => {
    const client = new MemoryClient();
    const durable = defineDurable("reply", async () => "done");
    const created = await client.create({ name: "reply", input: {} });
    const checkout = vi.spyOn(client, "checkout");

    await durable(created.id, { client, leaseToken: "batch-lease" });

    // MemoryClient grants every lease, so adoption itself is only observable
    // against the API. What the SDK owns is the camelCase -> wire mapping.
    expect(checkout).toHaveBeenCalledWith(created.id, {
      lease_token: "batch-lease",
    });
  });
});

describe("inputSchema validation", () => {
  const schema = z.object({ userId: z.string() });

  function createDurable() {
    return defineDurable({
      name: "schema-test",
      inputSchema: schema,
      run: async (ctx, input) => {
        return await ctx.step("echo", async () => input);
      },
    });
  }

  it("validates input on start", async () => {
    const durable = createDurable();
    const client = new MemoryClient();

    const result = await durable({ userId: "test-user" }, { client });

    expect(result.done).toBe(true);
    expect(result.result).toEqual({ userId: "test-user" });
  });

  it("rejects undefined input on start", async () => {
    const durable = createDurable();
    const client = new MemoryClient();

    await expect(
      durable(undefined as unknown as { userId: string }, { client }),
    ).rejects.toThrow();
  });

  it("rejects invalid input on start", async () => {
    const durable = createDurable();
    const client = new MemoryClient();

    await expect(
      // @ts-expect-error -- intentionally passing wrong type to test schema rejection
      durable({ userId: 123 }, { client }),
    ).rejects.toThrow();
  });

  // A workflow brings its own zod, often a different version from this
  // package's, so the schema is typed by shape: anything with `parse`.
  // DefineDurableOptions names SchemaLike in its public fields, so it is
  // imported here from the package root, as a caller would.
  it("accepts a schema that is not this package's zod", async () => {
    const foreignSchema = {
      parse(data: unknown): { userId: string } {
        if (typeof (data as { userId?: unknown }).userId !== "string") {
          throw new Error("userId must be a string");
        }
        return data as { userId: string };
      },
    } satisfies SchemaLike<{ userId: string }>;

    const durable = defineDurable({
      name: "foreign-schema-test",
      inputSchema: foreignSchema,
      run: async (ctx, input) => {
        expectTypeOf(input).toEqualTypeOf<{ userId: string }>();
        return await ctx.step("echo", async () => input.userId);
      },
    });

    const result = await durable(
      { userId: "test-user" },
      { client: new MemoryClient() },
    );
    expect(result.done).toBe(true);
    expect(result.result).toBe("test-user");

    await expect(
      // @ts-expect-error -- intentionally passing wrong type to test schema rejection
      durable({ userId: 123 }, { client: new MemoryClient() }),
    ).rejects.toThrow("userId must be a string");
  });

  it("rejects a parse that only takes some inputs", () => {
    // parse is called with whatever input arrives, so JSON (whose parse takes
    // a string) must not pass for a schema and quietly type the input `any`.
    expectTypeOf(JSON).not.toExtend<SchemaLike<{ userId: string }>>();
  });

  it("skips input validation on resume", async () => {
    const client = new MemoryClient();

    const waitingDurable = defineDurable({
      name: "schema-resume-test",
      inputSchema: schema,
      run: async (ctx, input) => {
        await ctx.wait("pause", 60);
        return input;
      },
    });

    const first = await waitingDurable({ userId: "test-user" }, { client });

    expect(first.done).toBe(false);
    expect(first.executionId).toBeDefined();

    // Expire the wait by setting resume_at to the past
    const waitOp = client
      .getOperations(first.executionId!)
      .find((op) => op.name === "pause");
    waitOp!.resume_at = new Date(Date.now() - 1000).toISOString();

    // Resume without input -- should not throw even though inputSchema exists
    const second = await waitingDurable(first.executionId!, { client });

    expect(second.done).toBe(true);
    expect(second.result).toEqual({ userId: "test-user" });
  });
});

describe("default client receives forwarded clock", () => {
  let baseDir: string;

  beforeEach(() => {
    // Use the filesystem adapter with a temp dir so state survives across
    // the two callable invocations (each call creates a fresh client).
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "zapier-durable-define-"));
    configureDurable({ adapter: "filesystem", fsDir: baseDir });
  });

  afterEach(() => {
    resetConfig();
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  it("forwards opts.clock through to the auto-created default client", async () => {
    // Exercises define.ts's `createClient(undefined, { clock: opts.clock })`.
    // Without forwarding, the auto-created FilesystemClient would use
    // defaultClock and never observe the mock clock advance — the second
    // call's checkout would not auto-complete the wait.
    const clock = new MockClock();

    const waiting = defineDurable({
      name: "default-client-clock",
      run: async (ctx) => {
        await ctx.wait("pause", 60);
        return "done";
      },
    });

    const first = await waiting({}, { clock });
    expect(first.done).toBe(false);

    clock.advance(61_000);

    const second = await waiting(first.executionId!, { clock });
    expect(second.done).toBe(true);
    expect(second.result).toBe("done");
  });
});

describe("ctx.wait sends duration_seconds", () => {
  it("checkpoints a wait with duration_seconds and no resume_at", async () => {
    const client = new MemoryClient();
    const checkpointSpy = vi.spyOn(client, "checkpoint");

    const durable = defineDurable("wait-send", async (ctx) => {
      await ctx.wait("pause", 60);
      return "done";
    });

    const first = await durable({}, { client });
    expect(first.done).toBe(false);

    const waitCall = checkpointSpy.mock.calls.find(
      ([, req]) => req.operation.name === "pause",
    );
    expect(waitCall).toBeDefined();
    expect(waitCall![1].operation).toMatchObject({
      type: "wait",
      status: "pending",
      duration_seconds: 60,
    });
    expect(waitCall![1].operation.resume_at).toBeUndefined();
  });
});
