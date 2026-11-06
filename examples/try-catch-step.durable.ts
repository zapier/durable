/**
 * Try-catch step durable example - catching step failures.
 *
 * When a step exhausts its retries, it throws a StepExhaustedError.
 * You can wrap step calls in try/catch to handle failures gracefully
 * instead of failing the entire durable.
 */

import { defineDurable } from "../src/index";

export default defineDurable("try-catch-step", async (ctx) => {
  let result: { status: string; data?: unknown; error?: string };

  try {
    // This step always fails, will eventually throw StepExhaustedError
    const data = await ctx.step("unreliable-api", async () => {
      throw new Error("API is down");
    });

    result = { status: "success", data };
  } catch (error) {
    // Caught the StepExhaustedError after retries exhausted
    result = {
      status: "fallback",
      error: error instanceof Error ? error.message : String(error),
    };
  }

  return result;
});
