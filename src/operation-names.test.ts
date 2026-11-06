import { beforeEach, describe, expect, it, vi } from "vitest";
import { getCallerContext, runWithCallerContext } from "@zapier/zapier-sdk";
import { loadOptionalSdkContext } from "./attribution";
import type * as AttributionModule from "./attribution";
import { MemoryClient } from "./clients/memory";
import { DurableValidationError } from "./errors";
import { runTick } from "./runner";

vi.mock("./attribution", async (importOriginal) => ({
  ...(await importOriginal<typeof AttributionModule>()),
  loadOptionalSdkContext: vi.fn(),
}));

describe.each([true, false])(
  "operation names with SDK context %s",
  (withSdk) => {
    beforeEach(() => {
      vi.mocked(loadOptionalSdkContext).mockResolvedValue(
        withSdk
          ? {
              getCallerContext: () => ({
                headers: getCallerContext().headers ?? undefined,
              }),
              runWithCallerContext,
            }
          : undefined,
      );
    });

    it.each(["step", "wait", "callback"] as const)(
      "rejects malformed Unicode before starting a %s",
      async (type) => {
        for (const name of ["a\uD800b", "\uDC00"]) {
          const client = new MemoryClient();
          const checkpoint = vi.spyOn(client, "checkpoint");
          const body = vi.fn(async () => "done");
          const result = await runTick(
            {
              name: "invalid-operation-name",
              run: async (ctx) => {
                if (type === "step") return ctx.step(name, body);
                if (type === "wait") return ctx.wait(name, 1);
                return ctx.createCallback(name);
              },
            },
            { client },
          );

          expect(result.done).toBe(true);
          expect(result.error).toBeInstanceOf(DurableValidationError);
          expect(result.error?.message).toContain("well-formed Unicode");
          expect(result.retrying).toBeUndefined();
          expect(body).not.toHaveBeenCalled();
          expect(checkpoint).not.toHaveBeenCalled();
        }
      },
    );

    it("accepts valid surrogate pairs without changing operation names", async () => {
      const client = new MemoryClient();
      const name = "send-通知-😀";
      const result = await runTick(
        {
          name: "unicode-operation-name",
          run: async (ctx) => ctx.step(name, async () => "done"),
        },
        { client },
      );

      expect(result.result).toBe("done");
      expect(client.getOperations(result.executionId!)[0].name).toBe(name);
    });
  },
);
