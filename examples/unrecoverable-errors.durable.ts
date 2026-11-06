/**
 * Unrecoverable errors durable example - errors outside steps.
 *
 * Errors thrown OUTSIDE of steps are unrecoverable. The durable fails
 * immediately with done: true and an error. There's no retry - the error
 * is fatal because it occurs in the orchestration layer, not in a step.
 */

import { defineDurable } from "../src/index";

export default defineDurable("unrecoverable-errors", async (ctx) => {
  // This step completes successfully
  const setup = await ctx.step("setup", async () => {
    return { ready: true };
  });

  // ERROR: Throwing outside a step is UNRECOVERABLE
  // This fails the entire durable immediately with no retry
  if (setup.ready) {
    throw new Error("Fatal error outside step - this cannot be retried");
  }

  // This is never reached
  const result = await ctx.step("process", async () => {
    return { processed: true };
  });

  return { setup, result };
});
