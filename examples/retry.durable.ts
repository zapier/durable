/**
 * Retry durable example - demonstrates automatic retry on transient failure.
 *
 * Durables are reentrant: you run them multiple times with the same
 * execution ID. This example simulates a "flaky" operation that fails
 * if called too quickly but succeeds after a delay.
 */

import { defineDurable } from "../src/index";

export default defineDurable("retry", async (ctx) => {
  // This step succeeds immediately and returns a timestamp
  const setup = await ctx.step("setup", async () => {
    return {
      startTime: Date.now(),
    };
  });

  // This step fails if called too quickly after setup, succeeds after delay
  // Simulates a service that needs time to become available
  const result = await ctx.step("flaky-operation", async () => {
    const currentTime = Date.now();
    const timeSinceStart = currentTime - setup.startTime;

    // Require at least 3 seconds delay to simulate service recovery
    if (timeSinceStart < 3000) {
      throw new Error(
        "Service temporarily unavailable - please retry after delay",
      );
    }

    return {
      success: true,
      timeSinceStart,
      message: "Operation succeeded after delay!",
    };
  });

  return { setup, result };
});
