/**
 * Wait inside step durable example - INVALID: shows what NOT to do.
 *
 * Calling ctx.wait or awaiting a callback promise INSIDE a step is invalid.
 * Steps must be atomic - they either complete or fail. The durable runtime
 * can only suspend between steps, not inside them.
 *
 * If you need to wait inside business logic, split it into multiple steps:
 *   1. Step that does work before the wait
 *   2. ctx.wait or callback at the top level
 *   3. Step that does work after the wait
 */

import { defineDurable } from "../src/index";

export default defineDurable("wait-inside-step", async (ctx) => {
  // BAD: Trying to wait inside a step
  const result = await ctx.step("step-with-wait", async () => {
    const before = { started: true };

    // ERROR: This is invalid - can't suspend inside a step
    await ctx.wait("inner-wait", 10);

    return { before, after: { completed: true } };
  });

  return result;
});
