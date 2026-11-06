/**
 * Non-deterministic OK durable example - safe non-determinism inside steps.
 *
 * Non-deterministic operations (Math.random, Date.now, UUIDs, fetch) are
 * SAFE inside steps because the result is cached. On replay, the cached
 * value is returned without re-executing the step function.
 */

import { defineDurable } from "../src/index";

export default defineDurable("non-deterministic-ok", async (ctx) => {
  // These non-deterministic calls are INSIDE steps - perfectly safe
  // On replay, the cached result is returned without re-executing

  const id = await ctx.step("generate-id", async () => {
    // Safe: result is cached
    return crypto.randomUUID();
  });

  const timestamp = await ctx.step("capture-time", async () => {
    // Safe: result is cached
    return new Date().toISOString();
  });

  const random = await ctx.step("generate-random", async () => {
    // Safe: result is cached
    return Math.random();
  });

  return { id, timestamp, random };
});
