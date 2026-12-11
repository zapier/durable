/**
 * Runner - Executes a tick of a durable execution.
 */

import type { DurableClient, Operation } from "./types";
import {
  DeferredReadUnavailableError,
  LeaseConflictError,
  RequestOutcomeUnknownError,
} from "./errors";
import { serializeError } from "./errorCause";
import { DeterminismGuard } from "./guard";
import { DormancyTracker } from "./dormancy";
import { DurableContext, type Clock, type RetryingStep } from "./context";
import { OperationBundleResolver } from "./externalization/resolver";
import { fetchAndDecodeBundle } from "./externalization/bundle";

export interface DurableResult<T> {
  done: boolean;
  result?: T;
  error?: Error;
  executionId?: string;
  /**
   * Steps that failed on this tick with attempts remaining, so the execution
   * suspended to retry. Present (non-empty) only on a suspended (`waiting`)
   * tick where at least one step burned an attempt; absent on completed and
   * failed returns and on suspends with no step failure (e.g. a `ctx.wait`).
   * Lets a host observe the error that occurred without waiting for the step
   * to exhaust.
   *
   * Entries record events, not state: each corresponds 1:1 with an attempt
   * burned during this tick, so a failure is reported exactly once, on the
   * tick it happened. A step still in retry backoff on a later tick is not
   * re-reported; the journal remains the authoritative view of which steps
   * are currently scheduled to retry.
   */
  retrying?: RetryingStep[];
}

export interface DurableDefinition<TInput, TOutput> {
  name: string;
  description?: string;
  run: (ctx: DurableContext, input: TInput) => Promise<TOutput>;
}

export interface RunTickOptions {
  client: DurableClient;
  executionId?: string;
  input?: unknown;
  inbox?: string;
  idempotencyKey?: string;
  leaseToken?: string;
  settleDelayMs?: number;
  logging?: boolean;
  guardEnabled?: boolean;
  /**
   * Clock for time operations. Defaults to Date.now(). Inject a mock for
   * testing. When using a mock clock, pass the same instance to the client
   * (e.g., MemoryClient) so wait auto-completion at checkout uses the same
   * time source.
   */
  clock?: Clock;
}

export interface ExecuteTickOptions {
  client: DurableClient;
  executionId: string;
  leaseToken: string;
  input: unknown;
  logging?: boolean;
  guardEnabled?: boolean;
}

/**
 * Execute the tick lifecycle on a pre-built DurableContext.
 *
 * This is the lower-level primitive that both runTick() and the SDK's
 * defineDurable use. The caller is responsible for:
 * - Creating/checking out the execution
 * - Constructing the DurableContext (possibly with extra fields via Object.assign)
 *
 * executeTick handles:
 * - Guard setup (logging, global guards, violation detection)
 * - Racing user code against dormancy and violations
 * - Releasing the execution with the correct status
 *
 * The ctx parameter accepts DurableContext or any subtype (e.g. with extra
 * fields Object.assigned by the SDK's define layer).
 */
export async function executeTick<TContext extends DurableContext, TOutput>(
  run: (ctx: TContext, input: unknown) => Promise<TOutput>,
  ctx: TContext,
  options: ExecuteTickOptions,
): Promise<DurableResult<TOutput>> {
  const {
    client,
    executionId,
    leaseToken,
    input,
    logging = false,
    guardEnabled = true,
  } = options;

  // Initialization failures belong to the worker; leave the lease to expire
  // so a healthy worker can retry without permanently failing the execution.
  await ctx.prepareCallerContext();

  const guard = DeterminismGuard.instance;
  guard.initGlobal();
  guard.setLogging(logging);

  if (guardEnabled) {
    guard.installGlobalGuards();
  }

  let rejectViolation: (error: Error) => void;
  const violationPromise = new Promise<never>((_, reject) => {
    rejectViolation = reject;
  });
  guard.setViolationCallback((error) => rejectViolation(error));

  try {
    const [winner, value] = await Promise.race([
      guard
        .runGuarded(() => ctx.runWithAttribution(() => run(ctx, input)))
        .then((r) => ["completed", r] as const),
      ctx.termination.then((r) => ["suspended", r] as const),
      violationPromise,
    ]);

    // A write whose outcome is unknown, or that lost the lease, ends the
    // tick with no release; the next tick replays what the server saved.
    const writeError = ctx.getWriteError();
    if (writeError) throw writeError;

    // A stored result that could not be read also ends the tick here. A
    // failure that may pass ends it with no release; the next tick reads the
    // result again. A missing or corrupt result fails the execution.
    const readError = ctx.getReadError();
    if (readError) throw readError;

    if (winner === "completed") {
      ctx.markReleased();
      const { done } = await client.release(executionId, {
        lease_token: leaseToken,
        status: "completed",
        output: value,
      });
      return { done, result: value, executionId };
    } else {
      const checkpointError = ctx.getCheckpointError();
      if (checkpointError) throw checkpointError;
      const pendingHold = ctx.getPendingHold();
      ctx.markReleased();
      const { done } = await client.release(executionId, {
        lease_token: leaseToken,
        status: "waiting",
        ...(pendingHold ? { run_state: pendingHold } : {}),
      });
      const retrying = ctx.getRetryingSteps();
      return retrying.length > 0
        ? { done, executionId, retrying }
        : { done, executionId };
    }
  } catch (error) {
    // The sticky writeError covers user code that caught the SDK error and
    // threw its own: the tick still must not release over an unknown write.
    // The sticky readError does the same for a stored result that could not
    // be read for a reason that may pass: releasing as failed would end a run
    // the next tick can continue.
    const writeError = ctx.getWriteError();
    const readError = ctx.getReadError();
    const retriableReadError =
      readError instanceof DeferredReadUnavailableError ? readError : undefined;
    if (
      writeError ||
      retriableReadError ||
      error instanceof RequestOutcomeUnknownError ||
      error instanceof LeaseConflictError
    ) {
      throw writeError ?? retriableReadError ?? error;
    }
    // A stored result that is missing or corrupt fails the execution with
    // that error, even when user code caught it and threw its own.
    const failure = readError ?? error;
    ctx.markReleased();
    const { done } = await client.release(executionId, {
      lease_token: leaseToken,
      status: "failed",
      // The workflow has unwound out of GUARDED mode, so a StepExhaustedError's
      // guarded cause is transparent here: serialize the full chain (wrapper +
      // underlying error, stack, and props) for the host to report.
      error: serializeError(failure),
    });
    return { done, error: failure as Error, executionId };
  } finally {
    guard.setViolationCallback(undefined);
  }
}

/**
 * Execute a single tick of a durable execution.
 *
 * A tick runs user code until it either completes or goes dormant (all work done,
 * waiting on external events). Multiple ticks may be needed to complete an
 * execution - each tick resumes from where the previous left off.
 *
 * @param durable - The durable definition to execute
 * @param options - Execution options
 * @returns Result containing done status, result/error, and executionId
 */
export async function runTick<TInput, TOutput>(
  durable: DurableDefinition<TInput, TOutput>,
  options: RunTickOptions,
): Promise<DurableResult<TOutput>> {
  const {
    client,
    settleDelayMs = 50,
    logging = false,
    guardEnabled = true,
    clock,
  } = options;

  // 1. Create execution if needed
  let executionId = options.executionId;
  if (!executionId) {
    const { id } = await client.create({
      name: durable.name,
      input: options.input,
      ...(options.inbox ? { inbox: options.inbox } : {}),
      ...(options.idempotencyKey
        ? { idempotency_key: options.idempotencyKey }
        : {}),
    });
    executionId = id;
  }

  // 2. Checkout (lease + state)
  const checkout = await client.checkout(
    executionId,
    options.leaseToken ? { lease_token: options.leaseToken } : undefined,
  );
  if (!checkout.leased) {
    throw new LeaseConflictError(executionId);
  }

  // 3. Build context
  const tracker = new DormancyTracker(settleDelayMs);
  tracker.setLogging(logging);

  const guard = DeterminismGuard.instance;
  const bundleResolver = new OperationBundleResolver(
    executionId,
    checkout.lease_token,
    {
      presignedFetcher: (block, scope) => fetchAndDecodeBundle(block, scope),
      deferredFetcher: (execId, opId, leaseToken) => {
        if (!client.fetchDeferred) {
          throw new Error(
            `Client does not implement fetchDeferred; cannot resolve externalized result for operation ${opId}`,
          );
        }
        return client.fetchDeferred(execId, opId, leaseToken);
      },
    },
  );
  const ctx = new DurableContext({
    client,
    tracker,
    guard,
    executionId,
    leaseToken: checkout.lease_token,
    operations: new Map(
      checkout.operations.map((op: Operation) => [op.name, op]),
    ),
    bundleResolver,
    clock,
    // Servers predating wire versioning don't echo the field; absent
    // means legacy behavior, which is safe in both directions.
    wireVersion: checkout.execution.wire_version ?? 0,
  });

  // 4. Delegate to executeTick
  return executeTick((c, input) => durable.run(c, input as TInput), ctx, {
    client,
    executionId,
    leaseToken: checkout.lease_token,
    input: checkout.execution.input,
    logging,
    guardEnabled,
  });
}
