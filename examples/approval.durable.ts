/**
 * Approval durable example - demonstrates callback-based waiting with an
 * SLA deadline.
 *
 * Durables are reentrant: you run them multiple times with the same
 * execution ID. The durable suspends until an external system delivers
 * a callback payload.
 */

import { defineDurable } from "../src/index";
import { z } from "zod";

export default defineDurable({
  name: "approval",
  description: "Approval durable example",
  inputSchema: z.object({
    userId: z.string(),
  }),
  run: async (ctx, input) => {
    // Step 1: Fetch user to approve (durable - only runs once)
    const user = await ctx.step("fetch-user", async () => {
      return {
        id: input.userId,
        name: "Jane Smith",
        requestType: "access-request",
      };
    });

    // Step 2: Wait for approval callback with a 24-hour SLA
    // The run function receives the callback URL and runs once (idempotently).
    // In production, you'd send this URL via email, Slack, etc.
    // timeoutSeconds gives the callback a server-enforced deadline: awaiting
    // settles to a CallbackResult (delivered or expired) and deadline
    // handling is plain branching on result.status - Promise.race over
    // durable operations is unsupported.
    // payloadSchema gives edge validation: the API returns a retryable 400
    // for invalid payloads.
    const [approvalPromise, callbackUrl] = await ctx.createCallback({
      name: "approval",
      timeoutSeconds: 24 * 60 * 60,
      payloadSchema: z.object({
        approved: z.boolean(),
        comment: z.string().optional(),
      }),
    });

    console.log(`\n📧 Approval needed for user: ${user.name}`);
    console.log(`   Request type: ${user.requestType}`);
    console.log(`   Callback URL: ${callbackUrl}`);
    console.log(
      `\n   To approve, POST to the callback URL with payload like:\n   {"approved": true}`,
    );

    const approval = await approvalPromise;

    // Step 3: Process the outcome (runs after delivery or expiry)
    const result = await ctx.step("process-approval", async () => {
      if (approval.status === "expired") {
        return {
          status: "escalated" as const,
          user: user.id,
          message: `No decision for ${user.name} within the SLA (expired at ${approval.at})`,
        };
      }

      if (approval.value.approved) {
        return {
          status: "approved" as const,
          user: user.id,
          message: `Access granted for ${user.name}`,
          comment: approval.value.comment,
        };
      }

      return {
        status: "denied" as const,
        user: user.id,
        message: `Access denied for ${user.name}`,
        comment: approval.value.comment,
      };
    });

    return { user, approval, result };
  },
});
