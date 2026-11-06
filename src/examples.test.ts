/**
 * End-to-end tests for durable examples.
 *
 * Runs all examples in ../examples/ against a real backend (filesystem by default).
 * Handles callbacks and waits automatically.
 *
 * Environment:
 *   ZAPIER_DURABLE_ADAPTER - "filesystem" (default), "zapier", or "memory"
 *   ZAPIER_DURABLE_API_URL - Base URL for REST API (if adapter=zapier)
 *   ZAPIER_DURABLE_API_TOKEN - JWT token (if adapter=zapier)
 *   ZAPIER_DURABLE_TEST_MAX_WAIT_SECONDS - cap wait durations (default: 2)
 *   ZAPIER_DURABLE_TEST_MAX_RETRY_DELAY_MILLISECONDS - cap retry delays (default: 500)
 */

import { describe, it, expect, beforeAll } from "vitest";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { configureDurable, createClient, getConfig } from "./config";
import type { DurableClient, Operation } from "./types";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.join(currentDir, "../examples");

// Test settings - cap durations for fast CI runs
const MAX_WAIT_SECONDS = 2;
const MAX_RETRY_DELAY_MS = 500;
const POLL_MS = 100;
const TEST_TIMEOUT_MS = 30000;

interface ExampleConfig {
  name: string;
  input?: unknown;
  callbackPayloads?: Record<string, unknown>;
  expectError?: boolean | RegExp;
  skip?: boolean;
  skipReason?: string;
}

const EXAMPLES: ExampleConfig[] = [
  // Simple examples - complete in one run
  { name: "simple", input: { userId: "test-user" } },
  { name: "sequential", input: { orderId: "ord-test-123" } },
  { name: "parallel", input: { userId: "test-user" } },
  { name: "empty-workflow", input: { value: 42 } },
  { name: "falsy-values", input: {} },
  { name: "step-returns-undefined", input: {} },
  { name: "map", input: {} },
  { name: "non-deterministic-ok", input: {} },

  // Wait examples - need timer to expire
  { name: "wait", input: {} },

  // Callback examples - need payload delivery
  {
    name: "callback",
    input: {},
    callbackPayloads: { "external-event": { message: "test-message" } },
  },
  {
    name: "approval",
    input: { userId: "test-user" },
    callbackPayloads: { approval: { approved: true, comment: "LGTM" } },
  },
  {
    name: "multiple-callbacks",
    input: {},
    callbackPayloads: {
      "manager-approval": { approved: true },
      "security-approval": { approved: true, comment: "Verified" },
    },
  },
  {
    name: "catch-resistant",
    input: {},
    callbackPayloads: { "safe-callback": { value: "test-value" } },
  },

  // Retry examples
  { name: "retry", input: {} },
  { name: "try-catch-step", input: {} },

  // Error examples - expected to fail
  {
    name: "max-retries",
    input: {},
    expectError: /exhausted|Step .* failed/i,
  },
  {
    name: "duplicate-step-name",
    input: {},
    expectError: /duplicate|already exists/i,
  },
  {
    name: "unrecoverable-errors",
    input: {},
    expectError: true,
  },

  // Pathological - stress test
  {
    name: "pathological",
    input: {},
    callbackPayloads: {
      "maybe-fast-maybe-slow": { data: "callback-delivered" },
    },
  },

  // Invalid patterns - skip these
  {
    name: "callback-inside-step",
    skip: true,
    skipReason: "Intentionally invalid pattern",
  },
  {
    name: "wait-inside-step",
    skip: true,
    skipReason: "Intentionally invalid pattern",
  },
  {
    name: "determinism-check",
    skip: true,
    skipReason: "Intentionally demonstrates broken non-determinism",
  },
];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Run an example until completion, handling callbacks and waits.
 */
async function runExample(
  config: ExampleConfig,
  client: DurableClient,
): Promise<void> {
  const filePath = path.join(EXAMPLES_DIR, `${config.name}.durable.ts`);

  // Dynamic import the durable
  const module = await import(filePath);
  const durableFn = module.default;

  if (!durableFn || typeof durableFn !== "function") {
    throw new Error(`No default export function in ${config.name}`);
  }

  let executionId: string | undefined;
  let done = false;
  const deadline = Date.now() + TEST_TIMEOUT_MS;

  while (!done && Date.now() < deadline) {
    // Run/resume the durable
    const result = await durableFn(executionId ?? config.input ?? {}, {
      client,
    });

    executionId = result.executionId;
    done = result.done;

    if (done) {
      // Validate result
      if (config.expectError && !result.error) {
        throw new Error(`Expected error but got success`);
      }
      if (result.error && !config.expectError) {
        throw new Error(`Unexpected error: ${result.error.message}`);
      }
      if (config.expectError instanceof RegExp && result.error) {
        expect(result.error.message).toMatch(config.expectError);
      }
      return;
    }

    // Not done - need to deliver callbacks or wait for timers
    const checkout = await client.checkout(executionId!);

    if (!checkout.leased) {
      await sleep(POLL_MS);
      continue;
    }

    // Find pending callbacks and deliver payloads
    const pendingCallbacks = checkout.operations.filter(
      (op: Operation) => op.type === "callback" && op.status === "pending",
    );

    for (const cb of pendingCallbacks) {
      if (cb.callback_token && config.callbackPayloads?.[cb.name]) {
        const payload = config.callbackPayloads[cb.name];
        await client.callback(cb.callback_token, payload); // raw payload, no wrapper
      }
    }

    // Find pending waits and calculate earliest wake time
    const pendingWaits = checkout.operations.filter(
      (op: Operation) => op.type === "wait" && op.status === "pending",
    );

    let earliestWake: number | null = null;
    for (const wait of pendingWaits) {
      if (wait.resume_at) {
        const wakeTime = new Date(wait.resume_at).getTime();
        if (earliestWake === null || wakeTime < earliestWake) {
          earliestWake = wakeTime;
        }
      }
    }

    // Release the lease
    await client.release(executionId!, {
      lease_token: checkout.lease_token!,
      status: checkout.execution.status,
    });

    // Wait before next poll
    if (earliestWake !== null) {
      const waitTime = Math.max(0, earliestWake - Date.now());
      await sleep(Math.min(waitTime, POLL_MS));
    } else {
      await sleep(POLL_MS);
    }
  }

  if (!done) {
    throw new Error(`Timeout waiting for example to complete`);
  }
}

describe("Durable Examples", () => {
  let client: DurableClient;

  beforeAll(() => {
    // Set test mode env vars for faster tests
    process.env.ZAPIER_DURABLE_TEST_MAX_WAIT_SECONDS = String(MAX_WAIT_SECONDS);
    process.env.ZAPIER_DURABLE_TEST_MAX_RETRY_DELAY_MILLISECONDS =
      String(MAX_RETRY_DELAY_MS);

    // Configure durable
    const baseConfig = getConfig();
    configureDurable({
      ...baseConfig,
      adapter: baseConfig.adapter ?? "filesystem",
    });

    client = createClient();
  });

  for (const example of EXAMPLES) {
    if (example.skip) {
      it.skip(`${example.name} - ${example.skipReason}`, () => {});
    } else {
      it(
        example.name,
        async () => {
          await runExample(example, client);
        },
        TEST_TIMEOUT_MS,
      );
    }
  }
});
