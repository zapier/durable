import { expect, it, vi } from "vitest";
import { MemoryClient } from "./clients/memory";
import { runTick } from "./runner";
import { deriveOperationId, loadOptionalSdkContext } from "./attribution";
import type * as AttributionModule from "./attribution";

vi.mock("./attribution", async (importOriginal) => {
  const original = await importOriginal<typeof AttributionModule>();
  return {
    ...original,
    loadOptionalSdkContext: vi.fn(async () => undefined),
    deriveOperationId: vi.fn(original.deriveOperationId),
  };
});

it("preserves the execution lease when the installed SDK cannot initialize", async () => {
  const client = new MemoryClient();
  const error = new Error("sdk initialization failed");
  vi.mocked(loadOptionalSdkContext).mockRejectedValueOnce(error);
  const { id } = await client.create({ name: "broken-sdk", input: {} });
  const run = vi.fn(async () => "done");
  const release = vi.spyOn(client, "release");

  await expect(
    runTick({ name: "broken-sdk", run }, { client, executionId: id }),
  ).rejects.toBe(error);

  expect(run).not.toHaveBeenCalled();
  expect(release).not.toHaveBeenCalled();
  expect(client.getExecution(id)).toMatchObject({
    status: "running",
    lease_token: expect.any(String),
    lease_expires_at: expect.any(String),
  });
});

it("does not calculate attribution-only IDs without the optional context API", async () => {
  const client = new MemoryClient();
  vi.mocked(deriveOperationId).mockClear();
  const result = await runTick(
    {
      name: "without-sdk",
      run: async (ctx) => {
        expect(deriveOperationId).not.toHaveBeenCalled();
        return ctx.step("send", async () => {
          await Promise.resolve();
          expect(deriveOperationId).not.toHaveBeenCalled();
          return "done";
        });
      },
    },
    { client },
  );
  expect(result.result).toBe("done");
  expect(loadOptionalSdkContext).toHaveBeenCalled();
  // The adapter still calculates the ID required to persist its row.
  expect(deriveOperationId).toHaveBeenCalledTimes(1);
});
