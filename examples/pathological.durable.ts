/**
 * Pathological durable example - stress test with mixed suspension types.
 *
 * Combines multiple challenging patterns in a single Promise.all:
 * - 3 flaky steps (20% failure rate each)
 * - 1 callback (external delivery timing unknown)
 * - 3 wait timers (10s, 60s, 120s)
 *
 * This exercises race conditions, partial completion, retry behavior,
 * and mixed suspension types. Useful for testing the execution engine.
 */

import { defineDurable } from "../src/index";

const maybeFail = async () => {
  if (Math.random() < 0.2) {
    throw new Error("failed");
  }
  return "success";
};

export default defineDurable("pathological", async (ctx) => {
  const [callbackPromise, _callbackUrl] = await ctx.createCallback({
    name: "maybe-fast-maybe-slow",
  });

  const results = await Promise.all([
    ctx.step("maybe-fail", maybeFail),
    ctx.step("maybe-fail-2", maybeFail),
    ctx.step("maybe-fail-3", maybeFail),
    callbackPromise,
    ctx.wait("basic-wait", 10),
    ctx.wait("basic-wait-2", 60),
    ctx.wait("basic-wait-3", 120),
  ]);

  return { results };
});
