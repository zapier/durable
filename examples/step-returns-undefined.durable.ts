/**
 * Step returns undefined/null durable example - edge case handling.
 *
 * Steps can return undefined or null. These values are stored and replayed
 * correctly. This is important for steps that perform side effects without
 * meaningful return values.
 */

import { defineDurable } from "../src/index";

export default defineDurable("step-returns-undefined", async (ctx) => {
  // Explicit null return
  const explicit = await ctx.step("return-null", async () => {
    return null;
  });

  // Implicit undefined return (no return statement)
  const implicit = await ctx.step("return-undefined", async () => {
    // Side effect only, no return
    console.log("Side effect executed");
  });

  // Empty object (different from undefined/null)
  const empty = await ctx.step("return-empty-object", async () => {
    return {};
  });

  return { explicit, implicit, empty };
});
