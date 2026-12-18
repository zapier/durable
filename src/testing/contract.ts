/**
 * Runner-agnostic contract test suites for `DurableClient` and
 * `DueExecutionSource` adapters.
 *
 * Split into two layers:
 * - Required semantic suites (`durableClientContractCases`,
 *   `dueExecutionSourceContractCases`) define the core contract any adapter
 *   must satisfy.
 * - Opt-in compatibility suites (`zapierClientCompatibilityCases`,
 *   `zapierDueSourceCompatibilityCases`) verify stricter rules enforced by
 *   Zapier's hosted runner (idempotency conflicts, exclusive leases, terminal
 *   checkout errors, and timed claim expiry).
 *
 * No test-runner or Node-only imports: iterate the returned cases inside
 * Vitest (`it`), `node:test` (`test`), Bun, or any custom runner.
 */

import type { Clock } from "../context";
import {
  CallbackConflictError,
  CallbackExpiredError,
  ExecutionTerminalError,
  IdempotencyConflictError,
  LeaseConflictError,
} from "../errors";
import type { DurableClient, DueExecutionSource } from "../types";

export interface DurableContractClock extends Clock {
  advance(ms: number): void;
}

export interface DurableContractCase {
  readonly name: string;
  readonly run: () => Promise<void>;
}

export interface DurableClientContractOptions<
  TClient extends DurableClient = DurableClient,
> {
  /** Create a fresh, isolated adapter bound to `clock`. */
  createClient: (options: {
    clock: DurableContractClock;
  }) => TClient | Promise<TClient>;
  /** Optional teardown called after each case, even on failure. */
  cleanup?: (client: TClient) => void | Promise<void>;
}

export interface DueExecutionSourceContractOptions<
  TClient extends DueExecutionSource = DueExecutionSource,
> {
  /** Create a fresh, isolated due-execution adapter bound to `clock`. */
  createClient: (options: {
    clock: DurableContractClock;
  }) => TClient | Promise<TClient>;
  /** Optional teardown called after each case, even on failure. */
  cleanup?: (client: TClient) => void | Promise<void>;
}

const DEFAULT_START_MS = 1_700_000_000_000;

function createContractClock(
  initialMs = DEFAULT_START_MS,
): DurableContractClock {
  let current = initialMs;
  return {
    now: () => current,
    advance(ms: number) {
      current += ms;
    },
  };
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Contract assertion failed: ${message}`);
  }
}

function assertEqual<T>(actual: T, expected: T, label: string): void {
  if (!Object.is(actual, expected)) {
    throw new Error(
      `Contract assertion failed (${label}): expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

function assertDeepEqual(
  actual: unknown,
  expected: unknown,
  label: string,
): void {
  const actualJson = JSON.stringify(actual);
  const expectedJson = JSON.stringify(expected);
  if (actualJson !== expectedJson) {
    throw new Error(
      `Contract assertion failed (${label}): expected ${expectedJson}, got ${actualJson}`,
    );
  }
}

async function assertRejectsInstance(
  fn: () => Promise<unknown>,
  expectedError: new (...args: never[]) => Error,
  label: string,
): Promise<void> {
  let caught: unknown;
  let threw = false;
  try {
    await fn();
  } catch (error) {
    threw = true;
    caught = error;
  }
  if (!threw) {
    throw new Error(
      `Contract assertion failed (${label}): expected rejection with ${expectedError.name}, but promise resolved`,
    );
  }
  // tsup bundles each entry point (`@zapier/zapier-durable` and
  // `@zapier/zapier-durable/testing`) with its own copy of the error classes,
  // so an external adapter that throws the root package's error fails a bare
  // `instanceof` against this entry point's copy. Fall back to the error's
  // `name`, which every durable error class sets explicitly.
  const matches =
    caught instanceof expectedError ||
    (caught instanceof Error && caught.name === expectedError.name);
  if (!matches) {
    const actualName =
      caught instanceof Error ? caught.constructor.name : typeof caught;
    throw new Error(
      `Contract assertion failed (${label}): expected ${expectedError.name}, got ${actualName} (${String(caught)})`,
    );
  }
}

function makeCase<TClient extends DurableClient>(
  options: {
    createClient: (args: {
      clock: DurableContractClock;
    }) => TClient | Promise<TClient>;
    cleanup?: (client: TClient) => void | Promise<void>;
  },
  name: string,
  body: (args: {
    client: TClient;
    clock: DurableContractClock;
  }) => Promise<void>,
): DurableContractCase {
  return {
    name,
    async run() {
      const clock = createContractClock();
      const client = await options.createClient({ clock });
      try {
        await body({ client, clock });
      } finally {
        await options.cleanup?.(client);
      }
    },
  };
}

/**
 * Required semantic contract test cases for any `DurableClient` adapter.
 *
 * Covers execution creation, idempotent reuse, checkout, checkpoint replay and
 * in-place retry updates, elapsed wait completion, callback delivery and
 * validation, and release completion flags.
 *
 * For stricter rules enforced by Zapier's hosted runner, also run
 * `zapierClientCompatibilityCases`.
 */
export function durableClientContractCases<
  TClient extends DurableClient = DurableClient,
>(options: DurableClientContractOptions<TClient>): DurableContractCase[] {
  return [
    makeCase(
      options,
      "create returns a running execution with a generated id",
      async ({ client }) => {
        const created = await client.create({
          name: "order-workflow",
          input: { orderId: "ord_1" },
          metadata: { source: "test" },
        });
        assert(
          typeof created.id === "string" && created.id.length > 0,
          "id must be a non-empty string",
        );
        assertEqual(created.name, "order-workflow", "name");
        assertEqual(created.status, "running", "status");
        assert(
          typeof created.created_at === "string" &&
            created.created_at.length > 0,
          "created_at must be an ISO timestamp string",
        );
      },
    ),

    makeCase(
      options,
      "create with matching inbox and idempotency_key returns the existing execution",
      async ({ client }) => {
        const req = {
          name: "reply",
          input: { threadTs: "100.1", text: "hello" },
          inbox: "slack-replies",
          idempotency_key: "msg-1",
        };
        const first = await client.create(req);
        const second = await client.create(req);
        assertEqual(second.id, first.id, "id");
        assertEqual(second.inbox, "slack-replies", "inbox");
        assertEqual(second.idempotency_key, "msg-1", "idempotency_key");
      },
    ),

    makeCase(
      options,
      "checkout returns leased=false for an unknown execution",
      async ({ client }) => {
        const res = await client.checkout(
          "00000000-0000-7000-8000-000000000000",
        );
        assertEqual(res.leased, false, "leased");
      },
    ),

    makeCase(
      options,
      "checkpoint persists a step result and subsequent checkout replays it",
      async ({ client }) => {
        const created = await client.create({
          name: "enrich",
          input: { email: "a@example.com" },
        });
        const first = await client.checkout(created.id);
        assert(first.leased, "expected first checkout to acquire lease");
        assertDeepEqual(
          first.execution.input,
          { email: "a@example.com" },
          "input",
        );
        assertEqual(first.operations.length, 0, "initial operations length");

        const cp = await client.checkpoint(created.id, {
          lease_token: first.lease_token,
          operation: {
            name: "lookup",
            type: "step",
            status: "completed",
            result: { plan: "pro" },
          },
        });
        assertEqual(cp.ok, true, "checkpoint.ok");
        assertEqual(cp.operation.name, "lookup", "operation.name");
        assertEqual(cp.operation.status, "completed", "operation.status");
        assertDeepEqual(
          cp.operation.result,
          { plan: "pro" },
          "operation.result",
        );

        await client.release(created.id, {
          lease_token: first.lease_token,
          status: "waiting",
        });

        const replay = await client.checkout(created.id);
        assert(replay.leased, "expected replay checkout to acquire lease");
        assertEqual(replay.operations.length, 1, "replayed operations length");
        assertDeepEqual(
          replay.operations[0]?.result,
          { plan: "pro" },
          "replayed step result",
        );
      },
    ),

    makeCase(
      options,
      "checkpoint updates an existing operation in place across retries",
      async ({ client, clock }) => {
        const created = await client.create({ name: "retry-flow", input: {} });
        const leased = await client.checkout(created.id);
        assert(leased.leased, "expected checkout to acquire lease");

        await client.checkpoint(created.id, {
          lease_token: leased.lease_token,
          operation: {
            name: "call-api",
            type: "step",
            status: "failed",
            error: { message: "503" },
            retry_count: 1,
            max_attempts: 3,
            next_retry_at: new Date(clock.now() + 5_000).toISOString(),
          },
        });

        await client.checkpoint(created.id, {
          lease_token: leased.lease_token,
          operation: {
            name: "call-api",
            type: "step",
            status: "completed",
            result: { ok: true },
            retry_count: 1,
            max_attempts: 3,
          },
        });

        await client.release(created.id, {
          lease_token: leased.lease_token,
          status: "waiting",
        });

        const replay = await client.checkout(created.id);
        assert(replay.leased, "expected replay checkout to acquire lease");
        assertEqual(replay.operations.length, 1, "single operation row");
        assertEqual(
          replay.operations[0]?.status,
          "completed",
          "updated status",
        );
        assertDeepEqual(
          replay.operations[0]?.result,
          { ok: true },
          "updated result",
        );
      },
    ),

    makeCase(
      options,
      "checkout auto-completes elapsed pending waits and keeps future waits pending",
      async ({ client, clock }) => {
        const created = await client.create({ name: "wait-flow", input: {} });
        const leased = await client.checkout(created.id);
        assert(leased.leased, "expected checkout to acquire lease");

        await client.checkpoint(created.id, {
          lease_token: leased.lease_token,
          operation: {
            name: "cooldown",
            type: "wait",
            status: "pending",
            duration_seconds: 60,
          },
        });
        await client.release(created.id, {
          lease_token: leased.lease_token,
          status: "waiting",
        });

        clock.advance(30_000);
        const early = await client.checkout(created.id);
        assert(early.leased, "expected early checkout to acquire lease");
        assertEqual(
          early.operations[0]?.status,
          "pending",
          "early wait status",
        );
        await client.release(created.id, {
          lease_token: early.lease_token,
          status: "waiting",
        });

        clock.advance(30_000);
        const ready = await client.checkout(created.id);
        assert(ready.leased, "expected ready checkout to acquire lease");
        assertEqual(
          ready.operations[0]?.status,
          "completed",
          "elapsed wait status",
        );
      },
    ),

    makeCase(
      options,
      "callback delivers payloads by token and returns not_found for unknown tokens",
      async ({ client }) => {
        const missing = await client.callback("does-not-exist", { x: 1 });
        assert(
          "error" in missing && missing.error === "not_found",
          "unknown token returns not_found",
        );

        const created = await client.create({ name: "approval", input: {} });
        const leased = await client.checkout(created.id);
        assert(leased.leased, "expected checkout to acquire lease");

        const cp = await client.checkpoint(created.id, {
          lease_token: leased.lease_token,
          operation: {
            name: "wait-approval",
            type: "callback",
            status: "pending",
          },
        });
        const token = cp.operation.callback_token;
        assert(
          typeof token === "string" && token.length > 0,
          "callback_token must be generated by the adapter",
        );

        await client.release(created.id, {
          lease_token: leased.lease_token,
          status: "waiting",
        });

        const delivered = await client.callback(token, { approved: true });
        assert(
          "ok" in delivered && delivered.ok === true,
          "callback returns ok: true",
        );

        const replay = await client.checkout(created.id);
        assert(replay.leased, "expected replay checkout to acquire lease");
        assertEqual(
          replay.operations[0]?.status,
          "completed",
          "callback op status",
        );
        assertDeepEqual(
          replay.operations[0]?.payload,
          { approved: true },
          "callback payload",
        );
      },
    ),

    makeCase(
      options,
      "callback validates payload_schema and refuses duplicate or expired deliveries",
      async ({ client, clock }) => {
        const created = await client.create({ name: "cb-rules", input: {} });
        const leased = await client.checkout(created.id);
        assert(leased.leased, "expected checkout to acquire lease");

        const validated = await client.checkpoint(created.id, {
          lease_token: leased.lease_token,
          operation: {
            name: "cb-schema",
            type: "callback",
            status: "pending",
            payload_schema: {
              type: "object",
              properties: { decision: { type: "string" } },
              required: ["decision"],
            },
          },
        });
        const timed = await client.checkpoint(created.id, {
          lease_token: leased.lease_token,
          operation: {
            name: "cb-timeout",
            type: "callback",
            status: "pending",
            timeout_seconds: 30,
          },
        });
        await client.release(created.id, {
          lease_token: leased.lease_token,
          status: "waiting",
        });

        const bad = await client.callback(validated.operation.callback_token!, {
          decision: 123,
        });
        assert(
          "error" in bad && bad.error === "validation_failed",
          "invalid payload returns validation_failed",
        );

        const ok = await client.callback(validated.operation.callback_token!, {
          decision: "ship",
        });
        assert("ok" in ok && ok.ok === true, "valid payload succeeds");

        await assertRejectsInstance(
          () =>
            client.callback(validated.operation.callback_token!, {
              decision: "ship-again",
            }),
          CallbackConflictError,
          "duplicate callback delivery",
        );

        clock.advance(31_000);
        await assertRejectsInstance(
          () =>
            client.callback(timed.operation.callback_token!, { late: true }),
          CallbackExpiredError,
          "late callback delivery",
        );
      },
    ),

    makeCase(
      options,
      "release returns done=false for waiting and done=true for completed and failed",
      async ({ client }) => {
        const a = await client.create({ name: "rel-a", input: {} });
        const la = await client.checkout(a.id);
        assert(la.leased, "expected checkout for a");
        const waiting = await client.release(a.id, {
          lease_token: la.lease_token,
          status: "waiting",
        });
        assertEqual(waiting.ok, true, "waiting.ok");
        assertEqual(waiting.done, false, "waiting.done");

        const la2 = await client.checkout(a.id);
        assert(la2.leased, "expected second checkout for a");
        const completed = await client.release(a.id, {
          lease_token: la2.lease_token,
          status: "completed",
          output: { answer: 42 },
        });
        assertEqual(completed.ok, true, "completed.ok");
        assertEqual(completed.done, true, "completed.done");

        const b = await client.create({ name: "rel-b", input: {} });
        const lb = await client.checkout(b.id);
        assert(lb.leased, "expected checkout for b");
        const failed = await client.release(b.id, {
          lease_token: lb.lease_token,
          status: "failed",
          error: { message: "boom" },
        });
        assertEqual(failed.ok, true, "failed.ok");
        assertEqual(failed.done, true, "failed.done");
      },
    ),
  ];
}

/**
 * Opt-in compatibility checks matching stricter rules enforced by Zapier's
 * hosted runner:
 * - conflicting payloads on the same `(inbox, idempotency_key)` throw `IdempotencyConflictError`
 * - `checkout` enforces exclusive leases, adopts matching `lease_token`, and rejects stale tokens
 * - `checkout` on a terminal execution throws `ExecutionTerminalError`
 */
export function zapierClientCompatibilityCases<
  TClient extends DurableClient = DurableClient,
>(options: DurableClientContractOptions<TClient>): DurableContractCase[] {
  return [
    makeCase(
      options,
      "create rejects conflicting payload for the same inbox and idempotency_key",
      async ({ client }) => {
        await client.create({
          name: "reply",
          input: { text: "first" },
          inbox: "slack-replies",
          idempotency_key: "msg-conflict",
        });
        await assertRejectsInstance(
          () =>
            client.create({
              name: "reply",
              input: { text: "different" },
              inbox: "slack-replies",
              idempotency_key: "msg-conflict",
            }),
          IdempotencyConflictError,
          "mismatched idempotency payload",
        );
      },
    ),

    makeCase(
      options,
      "checkout enforces exclusive leases and adopts matching lease_token",
      async ({ client }) => {
        const created = await client.create({ name: "leased", input: {} });
        const first = await client.checkout(created.id);
        assert(first.leased, "expected initial checkout to succeed");

        const competing = await client.checkout(created.id);
        assertEqual(
          competing.leased,
          false,
          "competing checkout without token",
        );

        const adopted = await client.checkout(created.id, {
          lease_token: first.lease_token,
        });
        assert(
          adopted.leased,
          "expected checkout with active lease_token to adopt",
        );

        await assertRejectsInstance(
          () =>
            client.checkpoint(created.id, {
              lease_token: "wrong-lease-token",
              operation: {
                name: "step-1",
                type: "step",
                status: "completed",
                result: 1,
              },
            }),
          LeaseConflictError,
          "checkpoint with wrong lease_token",
        );

        await assertRejectsInstance(
          () =>
            client.release(created.id, {
              lease_token: "wrong-lease-token",
              status: "waiting",
            }),
          LeaseConflictError,
          "release with wrong lease_token",
        );
      },
    ),

    makeCase(
      options,
      "checkout throws ExecutionTerminalError for completed or failed executions",
      async ({ client }) => {
        const done = await client.create({ name: "terminal-ok", input: {} });
        const ld = await client.checkout(done.id);
        assert(ld.leased, "expected checkout");
        await client.release(done.id, {
          lease_token: ld.lease_token,
          status: "completed",
          output: "ok",
        });
        await assertRejectsInstance(
          () => client.checkout(done.id),
          ExecutionTerminalError,
          "checkout on completed execution",
        );

        const failed = await client.create({
          name: "terminal-err",
          input: {},
        });
        const lf = await client.checkout(failed.id);
        assert(lf.leased, "expected checkout");
        await client.release(failed.id, {
          lease_token: lf.lease_token,
          status: "failed",
          error: { message: "nope" },
        });
        await assertRejectsInstance(
          () => client.checkout(failed.id),
          ExecutionTerminalError,
          "checkout on failed execution",
        );
      },
    ),
  ];
}

function checkoutForClaim(claim: string | undefined) {
  return claim !== undefined ? { lease_token: claim } : undefined;
}

/**
 * Required semantic contract test cases for any `DueExecutionSource` adapter
 * (`claimDue`).
 *
 * Works with both multi-worker backends that issue opaque `claim` tokens and
 * simpler single-process adapters (for example, local SQLite stores) that omit
 * `claim` or recover interrupted runs by process restart instead of timed
 * expiry. For Zapier hosted-runner lease rules, also run
 * `zapierDueSourceCompatibilityCases`.
 */
export function dueExecutionSourceContractCases<
  TClient extends DueExecutionSource = DueExecutionSource,
>(options: DueExecutionSourceContractOptions<TClient>): DurableContractCase[] {
  return [
    makeCase(
      options,
      "claimDue returns empty items when namespace has no due work",
      async ({ client }) => {
        const res = await client.claimDue({ namespace: "empty-ns" });
        assertEqual(res.items.length, 0, "items.length");
      },
    ),

    makeCase(
      options,
      "claimDue claims due work once, isolates namespaces, and preserves optional routing fields",
      async ({ client }) => {
        const first = await client.create({
          name: "job",
          input: { n: 1 },
          metadata: { team: "ops" },
          inbox: "ns-a",
        });
        await client.create({
          name: "job",
          input: { n: 2 },
          inbox: "ns-b",
        });

        const batch = await client.claimDue({
          namespace: "ns-a",
          claimSeconds: 60,
        });
        assertEqual(batch.items.length, 1, "claimed count");
        const item = batch.items[0]!;
        assertEqual(item.executionId, first.id, "claimed executionId");
        if (item.name !== undefined) {
          assertEqual(item.name, "job", "claimed name");
        }
        if (item.metadata !== undefined) {
          assertDeepEqual(item.metadata, { team: "ops" }, "claimed metadata");
        }

        const drained = await client.claimDue({ namespace: "ns-a" });
        assertEqual(
          drained.items.length,
          0,
          "second concurrent claim is empty",
        );

        const checked = await client.checkout(
          item.executionId,
          checkoutForClaim(item.claim),
        );
        assert(checked.leased, "checkout succeeds using claimed item");
        const released = await client.release(item.executionId, {
          lease_token: checked.lease_token,
          status: "completed",
          output: "done",
        });
        assertEqual(released.done, true, "released.done");
      },
    ),

    makeCase(
      options,
      "claimDue honors limit and returns oldest due execution first",
      async ({ client, clock }) => {
        const oldest = await client.create({
          name: "job",
          input: { order: 1 },
          inbox: "ordered",
        });
        clock.advance(1_000);
        const newer = await client.create({
          name: "job",
          input: { order: 2 },
          inbox: "ordered",
        });

        const first = await client.claimDue({
          namespace: "ordered",
          limit: 1,
        });
        assertEqual(first.items.length, 1, "first batch size");
        assertEqual(
          first.items[0]?.executionId,
          oldest.id,
          "oldest claimed first",
        );

        const second = await client.claimDue({
          namespace: "ordered",
          limit: 1,
        });
        assertEqual(second.items.length, 1, "second batch size");
        assertEqual(
          second.items[0]?.executionId,
          newer.id,
          "newer claimed second",
        );
      },
    ),

    makeCase(
      options,
      "claimDue holds waiting executions until resume_at elapses",
      async ({ client, clock }) => {
        const startMs = clock.now();
        const created = await client.create({
          name: "sleepy",
          input: {},
          inbox: "wait-ns",
        });
        const first = await client.claimDue({ namespace: "wait-ns" });
        const checked = await client.checkout(
          created.id,
          checkoutForClaim(first.items[0]?.claim),
        );
        assert(checked.leased, "expected checkout");

        await client.checkpoint(created.id, {
          lease_token: checked.lease_token,
          operation: {
            name: "pause",
            type: "wait",
            status: "pending",
            duration_seconds: 120,
          },
        });
        await client.release(created.id, {
          lease_token: checked.lease_token,
          status: "waiting",
        });

        clock.advance(60_000);
        const tooSoon = await client.claimDue({ namespace: "wait-ns" });
        assertEqual(tooSoon.items.length, 0, "not due before resume_at");
        if (tooSoon.nextCheckAt !== undefined) {
          const hintMs = Date.parse(tooSoon.nextCheckAt);
          assert(!Number.isNaN(hintMs), "nextCheckAt must be a valid ISO date");
          assert(
            hintMs >= clock.now() && hintMs <= startMs + 120_000,
            `nextCheckAt (${tooSoon.nextCheckAt}) must fall between now and resume_at`,
          );
        }

        clock.advance(60_000);
        const due = await client.claimDue({ namespace: "wait-ns" });
        assertEqual(due.items.length, 1, "due at resume_at");
        assertEqual(due.items[0]?.executionId, created.id, "due executionId");
      },
    ),

    makeCase(
      options,
      "claimDue wakes an execution waiting on a callback once delivered",
      async ({ client }) => {
        const created = await client.create({
          name: "cb-wake",
          input: {},
          inbox: "cb-ns",
        });
        const first = await client.claimDue({ namespace: "cb-ns" });
        const checked = await client.checkout(
          created.id,
          checkoutForClaim(first.items[0]?.claim),
        );
        assert(checked.leased, "expected checkout");

        const cp = await client.checkpoint(created.id, {
          lease_token: checked.lease_token,
          operation: {
            name: "approval",
            type: "callback",
            status: "pending",
          },
        });
        await client.release(created.id, {
          lease_token: checked.lease_token,
          status: "waiting",
        });

        const parked = await client.claimDue({ namespace: "cb-ns" });
        assertEqual(parked.items.length, 0, "parked while awaiting callback");

        await client.callback(cp.operation.callback_token!, { ok: true });

        const woken = await client.claimDue({ namespace: "cb-ns" });
        assertEqual(woken.items.length, 1, "woken after callback delivery");
        assertEqual(
          woken.items[0]?.executionId,
          created.id,
          "woken executionId",
        );
      },
    ),

    makeCase(
      options,
      "claimDue never returns completed or failed executions",
      async ({ client, clock }) => {
        const created = await client.create({
          name: "finish",
          input: {},
          inbox: "done-ns",
        });
        const first = await client.claimDue({
          namespace: "done-ns",
          claimSeconds: 10,
        });
        const checked = await client.checkout(
          created.id,
          checkoutForClaim(first.items[0]?.claim),
        );
        assert(checked.leased, "expected checkout");
        await client.release(created.id, {
          lease_token: checked.lease_token,
          status: "completed",
          output: { ok: true },
        });

        clock.advance(60_000);
        const after = await client.claimDue({ namespace: "done-ns" });
        assertEqual(after.items.length, 0, "terminal execution not claimed");
      },
    ),
  ];
}

/**
 * Opt-in compatibility checks for `DueExecutionSource` adapters matching
 * Zapier's hosted runner lease rules:
 * - each claimed item carries a non-empty `claim` token that fences foreign checkouts
 * - unworked executions become claimable again after `claimSeconds` expires
 */
export function zapierDueSourceCompatibilityCases<
  TClient extends DueExecutionSource = DueExecutionSource,
>(options: DueExecutionSourceContractOptions<TClient>): DurableContractCase[] {
  return [
    makeCase(
      options,
      "checkout adopts the opaque claim token and rejects callers without it",
      async ({ client }) => {
        const created = await client.create({
          name: "job",
          input: {},
          inbox: "adopt-ns",
        });
        const batch = await client.claimDue({
          namespace: "adopt-ns",
          claimSeconds: 60,
        });
        const claim = batch.items[0]?.claim;
        assert(
          typeof claim === "string" && claim.length > 0,
          "expected non-empty claim token",
        );

        const foreign = await client.checkout(created.id);
        assertEqual(foreign.leased, false, "foreign checkout rejected");

        const adopted = await client.checkout(created.id, {
          lease_token: claim,
        });
        assert(adopted.leased, "checkout with claim token succeeds");

        const released = await client.release(created.id, {
          lease_token: adopted.lease_token,
          status: "completed",
          output: "done",
        });
        assertEqual(released.done, true, "released.done");
      },
    ),

    makeCase(
      options,
      "claimDue returns an unworked execution after claimSeconds expires",
      async ({ client, clock }) => {
        const created = await client.create({
          name: "recover",
          input: {},
          inbox: "recover-ns",
        });
        const first = await client.claimDue({
          namespace: "recover-ns",
          claimSeconds: 30,
        });
        assertEqual(first.items[0]?.executionId, created.id, "first claim");

        clock.advance(29_000);
        const stillHeld = await client.claimDue({ namespace: "recover-ns" });
        assertEqual(stillHeld.items.length, 0, "still held before expiry");

        clock.advance(2_000);
        const reclaimed = await client.claimDue({ namespace: "recover-ns" });
        assertEqual(reclaimed.items.length, 1, "reclaimed after expiry");
        assertEqual(
          reclaimed.items[0]?.executionId,
          created.id,
          "reclaimed executionId",
        );
      },
    ),
  ];
}
