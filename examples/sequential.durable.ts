/**
 * Sequential steps durable example - steps that depend on each other.
 *
 * Each step's output becomes input for the next step, forming a chain.
 * This is the most common pattern for multi-step workflows.
 */

import { defineDurable } from "../src/index";
import { z } from "zod";

export default defineDurable({
  name: "sequential",
  inputSchema: z.object({
    orderId: z.string(),
  }),
  run: async (ctx, input) => {
    // Step 1: Fetch order details
    const order = await ctx.step("fetch-order", async () => {
      return {
        id: input.orderId,
        items: ["widget-a", "widget-b"],
        quantity: 5,
      };
    });

    // Step 2: Check inventory (depends on order)
    const inventory = await ctx.step("check-inventory", async () => {
      return {
        orderId: order.id,
        itemsChecked: order.items,
        inStock: true,
        availableQuantity: 10,
      };
    });

    // Step 3: Reserve shipping (depends on inventory check)
    const shipping = await ctx.step("reserve-shipping", async () => {
      if (!inventory.inStock) {
        throw new Error("Cannot ship - items not in stock");
      }
      return {
        orderId: order.id,
        trackingNumber: `TRACK-${Date.now()}`,
        estimatedDays: 3,
      };
    });

    return { order, inventory, shipping };
  },
});
