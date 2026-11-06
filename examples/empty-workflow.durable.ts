/**
 * Empty workflow durable example - no steps, just returns.
 *
 * A durable can complete without any steps. This is valid but unusual.
 * The run function executes and returns immediately.
 */

import { defineDurable } from "../src/index";
import { z } from "zod";

export default defineDurable({
  name: "empty-workflow",
  inputSchema: z.object({
    value: z.number(),
  }),
  run: async (_ctx, input) => {
    // No steps - just pure computation on input
    // This completes immediately without any durable state
    return {
      passthrough: input.value,
      computed: input.value * 2,
    };
  },
});
