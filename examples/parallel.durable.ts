/**
 * Parallel steps durable example - independent steps running concurrently.
 *
 * When steps don't depend on each other, you can await them with Promise.all.
 * Each step is still durable and individually memoized.
 */

import { defineDurable } from "../src/index";
import { z } from "zod";

export default defineDurable({
  name: "parallel",
  inputSchema: z.object({
    userId: z.string(),
  }),
  run: async (ctx, input) => {
    // These three steps don't depend on each other, so we can run them in parallel
    const [user, preferences, activity] = await Promise.all([
      ctx.step("fetch-user", async () => {
        return {
          id: input.userId,
          name: "Alice",
          email: "alice@example.com",
        };
      }),

      ctx.step("fetch-preferences", async () => {
        return {
          userId: input.userId,
          theme: "dark",
          notifications: true,
        };
      }),

      ctx.step("fetch-activity", async () => {
        return {
          userId: input.userId,
          lastLogin: new Date().toISOString(),
          actionCount: 42,
        };
      }),
    ]);

    return { user, preferences, activity };
  },
});
