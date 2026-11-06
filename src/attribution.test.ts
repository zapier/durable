import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { validate as isUuid, version as getUuidVersion } from "uuid";
import { getCallerContext, runWithCallerContext } from "@zapier/zapier-sdk";
import { defineDurable } from "./define";
import type { DurableContext } from "./context";
import { runTick } from "./runner";
import { MemoryClient } from "./clients/memory";
import { FilesystemClient } from "./clients/filesystem";
import { MockClock } from "./test-helpers/mock-clock";
import type * as AttributionModule from "./attribution";

vi.mock("./attribution", async (importOriginal) => {
  const original = await importOriginal<typeof AttributionModule>();
  const sdk = await import("@zapier/zapier-sdk");
  return {
    ...original,
    loadOptionalSdkContext: async () => ({
      getCallerContext: sdk.getCallerContext,
      runWithCallerContext: sdk.runWithCallerContext,
    }),
  };
});

const directories: string[] = [];
afterEach(() => {
  directories
    .splice(0)
    .forEach((dir) => rmSync(dir, { recursive: true, force: true }));
  vi.restoreAllMocks();
});

function getReferenceId() {
  return new Headers(getCallerContext().headers ?? undefined).get(
    "zapier-reference-id",
  );
}

describe("durable caller attribution", () => {
  it("warns on prediction drift and uses the authoritative ID on retry", async () => {
    const clock = new MockClock();
    const client = new MemoryClient({ clock });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const checkpoint = client.checkpoint.bind(client);
    vi.spyOn(client, "checkpoint").mockImplementation(async (...args) => {
      const response = await checkpoint(...args);
      response.operation.id = "server-operation-id";
      return response;
    });
    const seen: (string | null)[] = [];
    const definition = {
      name: "drifting-server",
      run: async (ctx: DurableContext) =>
        ctx.step({
          name: "send",
          retryDelaySeconds: 0,
          run: async () => {
            seen.push(getReferenceId());
            if (seen.length === 1) throw new Error("retry me");
            return "done";
          },
        }),
    };
    const first = await runTick(definition, { client, input: {}, clock });
    expect(first.done).toBe(false);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      `[zapier-durable] execution ${first.executionId}: step "send" sent ` +
        `zapier-reference-id ${seen[0]}, but the server stored server-operation-id`,
    );
    clock.advance(60_000);
    const second = await runTick(definition, {
      client,
      executionId: first.executionId!,
      clock,
    });
    expect(second.result).toBe("done");
    expect(seen[1]).toBe("server-operation-id");
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("does not compare callback IDs to step predictions", async () => {
    const client = new MemoryClient();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const checkpoint = client.checkpoint.bind(client);
    vi.spyOn(client, "checkpoint").mockImplementation(async (...args) => {
      const response = await checkpoint(...args);
      response.operation.id = "server-callback-id";
      return response;
    });
    const result = await runTick(
      {
        name: "callback-attribution",
        run: async (ctx) => {
          await ctx.createCallback("approval");
          return "done";
        },
      },
      { client, input: {} },
    );
    expect(result.result).toBe("done");
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(["memory", "filesystem"])(
    "matches persisted %s operation IDs and restores the workflow scope",
    async (adapter) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const dir = mkdtempSync(join(tmpdir(), "durable-attribution-"));
      directories.push(dir);
      const client =
        adapter === "memory"
          ? new MemoryClient()
          : new FilesystemClient({ baseDir: dir });
      const seen: unknown[] = [];
      const workflow = defineDurable("attributed", async (ctx) => {
        seen.push(getReferenceId());
        expect(
          new Headers(getCallerContext().headers ?? undefined).get("X-Custom"),
        ).toBe("inherited");
        await Promise.all(
          ["first", "second"].map((name) =>
            ctx.step(name, async () => {
              await new Promise((resolve) => setTimeout(resolve, 2));
              const value = getReferenceId();
              expect(getCallerContext().packageOperation).toBe("outer");
              expect(
                new Headers(getCallerContext().headers ?? undefined).get(
                  "x-custom",
                ),
              ).toBe("inherited");
              runWithCallerContext(
                { packageOperation: "nested", headers: undefined },
                () => {
                  expect(getReferenceId()).toBe(value);
                  expect(getCallerContext().packageOperation).toBe("nested");
                },
              );
              seen.push(value);
              return value;
            }),
          ),
        );
        seen.push(getReferenceId());
        return "done";
      });
      const result = await runWithCallerContext(
        {
          packageOperation: "outer",
          headers: { "zapier-reference-id": "stale", "X-Custom": "inherited" },
        },
        async () => {
          const result = await workflow({}, { client });
          expect(getReferenceId()).toBe("stale");
          return result;
        },
      );
      expect(result.error).toBeUndefined();
      expect(isUuid(result.executionId!)).toBe(true);
      expect(getUuidVersion(result.executionId!)).toBe(7);
      expect(seen[0]).toBeNull();
      expect(seen[3]).toBeNull();
      const checkout = await client.checkout(result.executionId!);
      if (!checkout.leased) throw new Error("expected lease");
      expect(seen.slice(1, 3)).toEqual(
        expect.arrayContaining(checkout.operations.map((op) => op.id)),
      );
      expect(checkout.operations[0].id).not.toBe(checkout.operations[1].id);
      const count = seen.length;
      await runWithCallerContext({ headers: { "X-Custom": "inherited" } }, () =>
        workflow(result.executionId!, { client }),
      );
      expect(seen.length).toBe(count + 2);
      expect(seen.at(-1)).toBeNull();
      expect(getCallerContext()).toEqual({});
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it("resumes malformed filesystem execution IDs with stable attribution across retries and restarts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "durable-legacy-attribution-"));
    directories.push(dir);
    const clock = new MockClock();
    const client = new FilesystemClient({ baseDir: dir, clock });
    const { id } = await client.create({
      name: "legacy-filesystem",
      input: {},
    });
    const { operation } = await client.checkpoint(id, {
      lease_token: "lease",
      operation: {
        name: "completed",
        type: "step",
        status: "completed",
        result: "saved",
      },
    });
    // Older clients wrote UUIDs with a nine-character final segment.
    const legacyId = "0195c52e-f105-7abc-9234-56789abcd";
    const executionDir = join(dir, "executions", legacyId);
    renameSync(join(dir, "executions", id), executionDir);
    writeFileSync(
      join(executionDir, "execution.json"),
      JSON.stringify({
        ...client.getExecution(legacyId),
        id: legacyId,
      }),
    );
    writeFileSync(
      join(executionDir, "operations.json"),
      JSON.stringify([
        { ...operation, id: "legacy-operation-id", execution_id: legacyId },
      ]),
    );
    const completed = vi.fn(async () => "rerun");
    const seen: (string | null)[] = [];
    const definition = {
      name: "legacy-filesystem",
      run: async (ctx: DurableContext) => {
        expect(await ctx.step("completed", completed)).toBe("saved");
        return ctx.step({
          name: "send",
          retryDelaySeconds: 0,
          run: async () => {
            seen.push(getReferenceId());
            if (seen.length === 1) throw new Error("retry me");
            return "done";
          },
        });
      },
    };
    const first = await runTick(definition, {
      client,
      executionId: legacyId,
      clock,
    });
    expect(first.done).toBe(false);
    const storedId = client
      .getOperations(legacyId)
      .find((op) => op.name === "send")?.id;
    expect(storedId).toBeDefined();
    expect(isUuid(storedId!)).toBe(true);
    expect(seen).toEqual([storedId]);
    clock.advance(60_000);
    const restarted = new FilesystemClient({ baseDir: dir, clock });
    const second = await runTick(definition, {
      client: restarted,
      executionId: legacyId,
      clock,
    });
    expect(second.result).toBe("done");
    expect(seen).toEqual([storedId, storedId]);
    expect(completed).not.toHaveBeenCalled();
    expect(
      restarted.getOperations(legacyId).find((op) => op.name === "completed")
        ?.id,
    ).toBe("legacy-operation-id");
  });

  it("retains a legacy stored ID through retry and uses run-level context after step failure", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const clock = new MockClock();
    const client = new MemoryClient({ clock });
    const { id } = await client.create({ name: "legacy", input: {} });
    const checkout = await client.checkout(id);
    if (!checkout.leased) throw new Error("expected lease");
    const { operation } = await client.checkpoint(id, {
      lease_token: checkout.lease_token,
      operation: {
        name: "send",
        type: "step",
        status: "failed",
        retry_count: 1,
      },
    });
    operation.id = "legacy-operation-id";
    const seen: unknown[] = [];
    const definition = {
      name: "legacy",
      run: async (ctx: DurableContext) =>
        ctx.step({
          name: "send",
          retryDelaySeconds: 0,
          run: async () => {
            seen.push(getReferenceId());
            if (seen.length === 1) throw new Error("retry me");
            return "done";
          },
        }),
    };
    const first = await runTick(definition, { client, executionId: id, clock });
    expect(first.done).toBe(false);
    clock.advance(60_000);
    const second = await runTick(definition, {
      client,
      executionId: id,
      clock,
    });
    expect(second.result).toBe("done");
    expect(seen).toEqual(["legacy-operation-id", "legacy-operation-id"]);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    [
      "a271614b-1cd8-44c6-b581-c298c7dd27e1",
      "send-email",
      "92d35e77-3029-54a2-91ff-020c996f852c",
    ],
    [
      "0195c52e-f105-7abc-9234-56789abcdef0",
      "send-email",
      "15154032-3d8f-5b54-a386-be02c2dc8130",
    ],
    [
      "a271614b-1cd8-44c6-b581-c298c7dd27e1",
      "",
      "a8f89ad1-ebc7-54b3-848f-bfc4740fe301",
    ],
    [
      "a271614b-1cd8-44c6-b581-c298c7dd27e1",
      "step:通知/✓",
      "6e4c93f4-500b-52ad-8c80-cd4d332ca0ec",
    ],
    [
      "01900000-0000-7000-8000-000000000001",
      "fetch:日本語",
      "f0892d6b-b98f-53a0-953f-9bb7019f5c0b",
    ],
  ])(
    "matches the hosted runner vector for %s / %s",
    async (executionId, name, expected) => {
      const client = new MemoryClient();
      const { operation } = await client.checkpoint(executionId, {
        lease_token: "lease",
        operation: { name, type: "step", status: "completed" },
      });
      expect(operation.id).toBe(expected);
      const retry = await client.checkpoint(executionId, {
        lease_token: "lease",
        operation: { name, type: "step", status: "completed" },
      });
      expect(retry.operation.id).toBe(expected);
    },
  );
});
