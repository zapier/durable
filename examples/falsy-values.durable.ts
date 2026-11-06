/**
 * Falsy values durable example - edge case handling.
 *
 * Steps can return falsy values like false, 0, and "". These are valid JSON
 * values and must be stored/replayed correctly - not converted to null.
 */

import { defineDurable } from "../src/index";

export default defineDurable({
  name: "falsy-values",
  run: async (ctx) => {
    // Boolean false (not null, not undefined)
    const boolFalse = await ctx.step("return-false", async () => {
      return false;
    });

    // Numeric zero (not null, not undefined)
    const numZero = await ctx.step("return-zero", async () => {
      return 0;
    });

    // Empty string (not null, not undefined)
    const emptyString = await ctx.step("return-empty-string", async () => {
      return "";
    });

    return { boolFalse, numZero, emptyString };
  },
});
