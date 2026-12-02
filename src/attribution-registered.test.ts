import { afterEach, expect, it } from "vitest";
import { loadOptionalSdkContext } from "./attribution";

// An SDK that has loaded registers its caller-context functions here.
const key = Symbol.for("@zapier/zapier-sdk/caller-context-api");
const shared = globalThis as Record<symbol, unknown>;
const before = shared[key];

afterEach(() => {
  shared[key] = before;
});

it("uses the functions a loaded SDK registered", async () => {
  const registered = {
    CALLER_CONTEXT_HEADERS_SUPPORTED: true,
    runWithCallerContext: <T>(_context: unknown, run: () => T) => run(),
    getCallerContext: () => ({}),
  };
  shared[key] = registered;
  await expect(loadOptionalSdkContext()).resolves.toBe(registered);
});

it("does not use a registration it cannot call", async () => {
  const registered = { CALLER_CONTEXT_HEADERS_SUPPORTED: true };
  shared[key] = registered;
  // The lookup by package name takes over, and finds a usable SDK.
  const api = await loadOptionalSdkContext();
  expect(api).not.toBe(registered);
  expect(api?.runWithCallerContext).toBeTypeOf("function");
});
