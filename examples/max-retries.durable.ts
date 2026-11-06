/**
 * Max retries durable example - demonstrates retry exhaustion.
 *
 * Durables are reentrant: you run them multiple times with the same
 * execution ID. When a step fails, it can be retried up to maxAttempts.
 * After exhausting retries, the durable fails permanently.
 */

import { defineDurable } from "../src/index";

export default defineDurable("max-retries", async (ctx) => {
  // This step always fails, demonstrating retry behavior
  const result = await ctx.step("flaky-operation", async () => {
    // This operation always fails - simulates a permanently broken service
    throw new Error("Service permanently unavailable");
  });

  // This will never be reached due to permanent failure
  return { result };
});
