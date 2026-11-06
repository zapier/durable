/**
 * Duplicate step name durable example - demonstrates the error case.
 *
 * Step names must be unique within a durable execution. If you use the same
 * name twice, the runtime throws an error to prevent ambiguous state.
 */

import { defineDurable } from "../src/index";

export default defineDurable("duplicate-step-name", async (ctx) => {
  // First step named "fetch-data" - OK
  const first = await ctx.step("fetch-data", async () => {
    return { source: "first" };
  });

  // Second step with SAME name - ERROR
  // This will throw because step names must be unique
  const second = await ctx.step("fetch-data", async () => {
    return { source: "second" };
  });

  return { first, second };
});
