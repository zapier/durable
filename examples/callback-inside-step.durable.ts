/**
 * Callback inside step durable example - INVALID: shows what NOT to do.
 *
 * Creating and awaiting a callback INSIDE a step is invalid. Steps must be
 * atomic - they either complete or fail. The durable runtime can only
 * suspend between steps, not inside them.
 *
 * If you need a callback inside business logic, split it into multiple steps:
 *   1. Step that does work before the callback
 *   2. createCallback at the top level
 *   3. Step that does work after the callback resolves
 */

import { defineDurable } from "../src/index";
import { z } from "zod";

export default defineDurable("callback-inside-step", async (ctx) => {
  const [callbackPromise, _url] = await ctx.createCallback({
    name: "inner-callback",
    payloadSchema: z.object({ value: z.string() }),
  });

  const result = await ctx.step("step-with-callback", async () => {
    const before = { started: true };
    // BAD: Trying to create and await a callback inside a step
    const payload = await callbackPromise;
    return { before, payload };
  });

  return result;
});
