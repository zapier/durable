/**
 * Determinism check durable example - BAD non-determinism outside steps.
 *
 * Non-deterministic operations (Math.random, Date.now, fetch, UUIDs) OUTSIDE
 * of steps violate determinism. On replay, the code runs again but produces
 * different values, leading to inconsistent behavior.
 *
 * The determinism guard (ZAPIER_DURABLE_DETERMINISM_GUARD=on) catches these
 * at runtime and throws an error.
 */

import { defineDurable } from "../src/index";

export default defineDurable("determinism-check", async (ctx) => {
  // BAD: Non-deterministic operation OUTSIDE a step
  // This value changes on every replay, breaking determinism
  const badRandom = Math.random();

  // BAD: Date outside step
  const badTimestamp = new Date().toISOString();

  // The step will use these values, but on replay they'll be different
  const result = await ctx.step("use-bad-values", async () => {
    // But is safe inside a step
    return {
      random: badRandom,
      timestamp: badTimestamp,
    };
  });

  return result;
});
