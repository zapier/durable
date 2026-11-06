/**
 * Wait durable example - demonstrates timer-based waiting.
 *
 * Durables are reentrant: you run them multiple times with the same
 * execution ID. Each run replays completed steps and checks if waiting
 * conditions are satisfied.
 */

import { defineDurable } from "../src/index";

export default defineDurable("wait", async (ctx) => {
  // Step 1: Record start time (durable - only runs once)
  const start = await ctx.step("record-start", async () => {
    return {
      startedAt: new Date().toISOString(),
      message: "Starting 30 second wait...",
    };
  });

  // Step 2: Wait for 30 seconds
  // This suspends the durable until the timer expires.
  // Re-running before expiry returns "still waiting".
  await ctx.wait("thirty-seconds", 30);

  // Step 3: Record completion (only runs after wait expires)
  const end = await ctx.step("record-end", async () => {
    return {
      completedAt: new Date().toISOString(),
      message: "Wait completed!",
    };
  });

  return { start, end };
});
