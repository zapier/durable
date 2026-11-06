/**
 * Callback durable example - basic createCallback usage.
 *
 * This is the simplest callback pattern: create a callback, send the URL
 * somewhere, suspend until payload is delivered, then continue.
 */

import { defineDurable } from "../src/index";
import { z } from "zod";

export default defineDurable("callback", async (ctx) => {
  // Create a callback and get back [promise, url]
  const [callbackPromise, callbackUrl] = await ctx.createCallback({
    name: "external-event",
    payloadSchema: z.object({
      message: z.string(),
    }),
  });

  console.log(`\n🔗 Callback URL: ${callbackUrl}`);
  console.log(`   Waiting for external system to POST to this URL...`);

  // Suspend until callback is delivered
  const payload = await callbackPromise;

  return { payload };
});
