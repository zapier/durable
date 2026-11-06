/**
 * Map durable example - processing arrays with unique step IDs.
 *
 * When processing arrays, each iteration needs a unique step name.
 * Use the item's ID or index to create unique step names.
 */

import { defineDurable } from "../src/index";

export default defineDurable("map", async (ctx) => {
  const items = ["a", "b", "c"];

  // Process each item with a unique step name
  const results = await Promise.all(
    items.map((item, index) =>
      ctx.step(`process-item-${index}`, async () => {
        return {
          item,
          processed: true,
          index,
        };
      }),
    ),
  );

  return { results };
});
