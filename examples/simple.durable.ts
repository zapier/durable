/**
 * Simple durable example - completes in a single run.
 *
 * This is the simplest case: no waiting, no callbacks. Steps are still
 * durable - if you re-run with the same execution ID, steps replay from
 * stored results instead of re-executing.
 */

import { defineDurable } from "../src/index";
import { z } from "zod";

export default defineDurable({
  name: "simple",
  inputSchema: z.object({
    userId: z.string(),
  }),
  run: async (ctx, input) => {
    // Step 1: Fetch user data
    const user = await ctx.step("fetch-user", async () => {
      // In a real durable, this would call an API
      return {
        id: input.userId,
        name: "John Doe",
        email: "john@example.com",
      };
    });

    // Step 2: Process the user
    const result = await ctx.step("process-user", async () => {
      return {
        processed: true,
        userId: user.id,
        greeting: `Hello, ${user.name}!`,
      };
    });

    return { user, result };
  },
});
