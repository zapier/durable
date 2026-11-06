/**
 * Multiple callbacks durable example - waiting for multiple external events.
 *
 * You can create multiple callbacks and await them all with Promise.all,
 * the supported combinator. Each callback suspends independently and the
 * durable resumes once every one has settled.
 *
 * A callback created with timeoutSeconds settles to a CallbackResult
 * (delivered or expired), so a deadline on one approval cannot stall the
 * whole workflow; one without a timeout resolves the bare payload and
 * waits indefinitely. Promise.race over durable operations is unsupported
 * - branch on result.status instead.
 */

import { defineDurable } from "../src/index";
import { z } from "zod";

const approvalSchema = z.object({
  approved: z.boolean(),
  comment: z.string().optional(),
});

export default defineDurable("multiple-callbacks", async (ctx) => {
  // No deadline: resolves the bare payload, waits as long as it takes.
  const [managerPromise, managerUrl] = await ctx.createCallback({
    name: "manager-approval",
    payloadSchema: approvalSchema,
  });

  // 1-hour SLA: resolves a CallbackResult so the workflow can continue
  // with the expired outcome instead of waiting forever.
  const [securityPromise, securityUrl] = await ctx.createCallback({
    name: "security-approval",
    timeoutSeconds: 60 * 60,
    payloadSchema: approvalSchema,
  });

  console.log(`\n📧 Manager approval URL: ${managerUrl}`);
  console.log(`📧 Security approval URL: ${securityUrl}`);

  // Wait for both - order doesn't matter, both must settle
  const [manager, security] = await Promise.all([
    managerPromise,
    securityPromise,
  ]);

  const securityDecision =
    security.status === "delivered"
      ? `security ${security.value.approved ? "approved" : "denied"} at ${security.at}`
      : `security did not respond by ${security.at}`;

  return { manager, security, securityDecision };
});
