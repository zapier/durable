/**
 * Catch-resistant durable example - try/catch with callbacks is safe.
 *
 * Unlike some durable systems, wrapping createCallback/wait promises in
 * try/catch is perfectly safe. The suspension mechanism uses Promise.race
 * with a termination signal, so catching doesn't interfere with suspension.
 */

import { defineDurable } from "../src/index";
import { z } from "zod";

export default defineDurable("catch-resistant", async (ctx) => {
  let result: unknown;

  try {
    // This try/catch does NOT break suspension - it's safe
    const [callbackPromise, callbackUrl] = await ctx.createCallback({
      name: "safe-callback",
      payloadSchema: z.object({
        value: z.string(),
      }),
    });

    console.log(`\n🔗 Callback URL: ${callbackUrl}`);

    // Awaiting inside try/catch is fine - suspension still works
    result = await callbackPromise;
  } catch (error) {
    // This would only catch actual errors, not suspension
    result = { error: String(error) };
  }

  return { result };
});
