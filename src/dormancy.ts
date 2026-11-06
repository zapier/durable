/**
 * Dormancy Detection Library
 *
 * Tracks runtime phases and detects when it's safe to suspend execution.
 * The SDK calls our methods with opaque IDs. We don't validate or interpret
 * them - we just track phases and detect dormancy.
 */

// ----------------------------------------------------------------------------
// Types
// ----------------------------------------------------------------------------

/**
 * Runtime phases for dormancy detection.
 * These are tick-local and transient - not persisted.
 */
type RuntimePhase =
  | "ACTIVE" // User code running (blocks termination)
  | "REGISTERED" // Wait registered, not yet awaited
  | "WAITING" // Wait awaited, waiting on external event
  | "PAUSED" // Retry scheduled (SDK told us)
  | "COMPLETE"; // Done (SDK told us)

/**
 * Internal tracking - the library only cares about id and phase.
 * No name, no type - those are SDK concerns.
 */
interface TrackedOperation {
  id: string;
  phase: RuntimePhase;
  createdAt: number;
}

/**
 * Entry in the ready queue for race disambiguation.
 * Operations register here when they become ready; tracker releases in sortKey order.
 */
interface ReadyEntry {
  name: string;
  sortKey: number; // opaque - SDK provides timestamps, tracker just sorts
  resolve: () => void;
}

export interface TerminationResult {
  reason: "blockers_only";
  pendingBlockers: string[]; // IDs of waits - SDK decides what they mean
}

// ----------------------------------------------------------------------------
// TrackedPromise - Instrumented thenable
// ----------------------------------------------------------------------------

/**
 * A thenable wrapper that intercepts .then() to detect when user code awaits.
 *
 * This is the dormancy library's contribution: observe when promises are awaited.
 * The inner promise and its resolution mechanism are owned by the caller (SDK).
 *
 * Usage:
 *   let resolve: (v: T) => void;
 *   const inner = new Promise<T>(r => { resolve = r; });
 *   const tracked = new TrackedPromise(inner, () => tracker.activateWait(id));
 *   // Later: resolve(value)
 */
export class TrackedPromise<T> implements PromiseLike<T> {
  private _innerPromise: Promise<T>;
  private _awaited = false;
  private _onAwaited: () => void;

  constructor(innerPromise: Promise<T>, onAwaited: () => void) {
    this._innerPromise = innerPromise;
    this._onAwaited = onAwaited;
  }

  then<TResult1 = T, TResult2 = never>(
    onfulfilled?: ((value: T) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    if (!this._awaited) {
      this._awaited = true;
      this._onAwaited();
    }
    return this._innerPromise.then(onfulfilled, onrejected);
  }

  catch<TResult = never>(
    onrejected?: ((reason: unknown) => TResult | PromiseLike<TResult>) | null,
  ): Promise<T | TResult> {
    return this.then(null, onrejected);
  }

  finally(onfinally?: (() => void) | null): Promise<T> {
    return this.then(
      (value) => {
        onfinally?.();
        return value;
      },
      (reason) => {
        onfinally?.();
        throw reason;
      },
    );
  }

  /** For debugging - check if .then() was called */
  get isAwaited(): boolean {
    return this._awaited;
  }
}

// ----------------------------------------------------------------------------
// DormancyTracker - The core state machine
// ----------------------------------------------------------------------------

/**
 * Tracks runtime phases and detects when it's safe to suspend.
 *
 * The SDK calls our methods to update state. We don't know WHY
 * transitions happen - we just maintain the state machine and
 * detect dormancy (no ACTIVE + at least one WAITING/PAUSED).
 *
 * IDs are opaque strings - could be names, UUIDs, anything.
 * We don't validate or interpret them.
 */
export class DormancyTracker {
  private operations = new Map<string, TrackedOperation>();
  private terminationResolve?: (result: TerminationResult) => void;
  private settleTimeout?: ReturnType<typeof setTimeout>;
  private terminated = false;
  private logging = true;

  // Ready queue for race disambiguation
  private readyQueue: ReadyEntry[] = [];

  readonly termination: Promise<TerminationResult>;

  constructor(private settleDelayMs = 50) {
    this.termination = new Promise((resolve) => {
      this.terminationResolve = resolve;
    });
  }

  setLogging(enabled: boolean): void {
    this.logging = enabled;
  }

  // ---------------------------------------------------------------------------
  // Phase transitions (SDK calls these)
  // ---------------------------------------------------------------------------

  /** SDK calls this when starting work */
  beginWork(id: string): void {
    this.operations.set(id, {
      id,
      phase: "ACTIVE",
      createdAt: Date.now(),
    });
    this.log(`[${id}] → ACTIVE`);
    this.cancelPendingTermination();
  }

  /** SDK calls this when registering a wait (wait/callback) */
  registerWait(id: string): void {
    this.operations.set(id, {
      id,
      phase: "REGISTERED",
      createdAt: Date.now(),
    });
    this.log(`[${id}] → REGISTERED`);
    // Don't schedule termination - REGISTERED doesn't trigger it
  }

  /** Called via TrackedPromise.onAwaited when user code awaits */
  activateWait(id: string): void {
    const op = this.operations.get(id);
    if (op && op.phase === "REGISTERED") {
      op.phase = "WAITING";
      this.log(`[${id}] REGISTERED → WAITING`);
      this.maybeScheduleTermination();
    }
  }

  /** SDK calls this when operation completes (success or permanent failure) */
  complete(id: string): void {
    const op = this.operations.get(id);
    if (op && op.phase !== "COMPLETE") {
      const prev = op.phase;
      op.phase = "COMPLETE";
      this.log(`[${id}] ${prev} → COMPLETE`);
      this.maybeScheduleTermination();
    }
  }

  /** SDK calls this when scheduling a retry */
  pause(id: string): void {
    const op = this.operations.get(id);
    if (op) {
      op.phase = "PAUSED";
      this.log(`[${id}] → PAUSED`);
      this.maybeScheduleTermination();
    }
  }

  /** SDK calls this when resuming work after retry timer */
  resumeWork(id: string): void {
    const op = this.operations.get(id);
    if (op) {
      op.phase = "ACTIVE";
      this.log(`[${id}] → ACTIVE`);
      this.cancelPendingTermination();
    }
  }

  // ---------------------------------------------------------------------------
  // Ready queue for race disambiguation
  // ---------------------------------------------------------------------------

  /**
   * Register an operation as ready with a sortable key.
   * SDK provides timestamps as sortKeys; tracker releases in order.
   */
  registerReady(name: string, sortKey: number, resolve: () => void): void {
    this.readyQueue.push({ name, sortKey, resolve });
    // Keep sorted by sortKey (ascending - earliest first)
    this.readyQueue.sort((a, b) => a.sortKey - b.sortKey);
    this.log(
      `[${name}] ready (sortKey=${sortKey}, queue=${this.readyQueue.length})`,
    );
  }

  /**
   * Release the earliest ready operation. Returns true if one was released.
   * Called during settle loop when dormancy is detected.
   */
  private releaseNextReady(): boolean {
    if (this.readyQueue.length === 0) return false;
    const earliest = this.readyQueue.shift()!;
    this.log(`[${earliest.name}] releasing (sortKey=${earliest.sortKey})`);
    earliest.resolve();
    return true;
  }

  // ---------------------------------------------------------------------------
  // Termination detection (internal)
  // ---------------------------------------------------------------------------

  private shouldTerminate(): TerminationResult | null {
    if (this.terminated) return null;

    const ops = Array.from(this.operations.values());

    // Can't terminate if any work in flight
    if (ops.some((op) => op.phase === "ACTIVE")) {
      return null;
    }

    // Must have at least one WAITING or PAUSED blocker
    const blockers = ops.filter(
      (op) => op.phase === "WAITING" || op.phase === "PAUSED",
    );
    if (blockers.length === 0) {
      return null;
    }

    return {
      reason: "blockers_only",
      pendingBlockers: blockers.map((b) => b.id),
    };
  }

  private maybeScheduleTermination(): void {
    if (this.terminated) return;

    const result = this.shouldTerminate();
    if (result) {
      this.cancelPendingTermination();
      this.settleTimeout = setTimeout(() => {
        this.runSettleLoop();
      }, this.settleDelayMs);
    }
  }

  /**
   * Settle loop: release ready operations in order, re-check dormancy after each.
   * This handles both Promise.race (earliest wins, tick continues) and Promise.all
   * (all eventually resolve) semantics correctly.
   */
  private runSettleLoop(): void {
    if (this.terminated) return;

    // Check if we should terminate
    const result = this.shouldTerminate();
    if (!result) {
      // Not dormant anymore - user code continued
      return;
    }

    // Try to release a ready operation
    if (this.releaseNextReady()) {
      // Released one - schedule re-check after settle delay
      // (releasing might trigger new work, or just resolve a Promise.race)
      this.settleTimeout = setTimeout(() => {
        this.runSettleLoop();
      }, this.settleDelayMs);
      return;
    }

    // No ready operations and still dormant - actually terminate
    this.terminated = true;
    this.log(`TERMINATING: ${result.pendingBlockers.join(", ")}`);
    this.terminationResolve?.(result);
  }

  private cancelPendingTermination(): void {
    if (this.settleTimeout) {
      clearTimeout(this.settleTimeout);
      this.settleTimeout = undefined;
    }
  }

  private log(msg: string): void {
    if (this.logging) {
      console.log(`  [dormancy] ${msg}`);
    }
  }

  get stats() {
    const ops = Array.from(this.operations.values());
    return {
      total: ops.length,
      active: ops.filter((o) => o.phase === "ACTIVE").length,
      registered: ops.filter((o) => o.phase === "REGISTERED").length,
      waiting: ops.filter((o) => o.phase === "WAITING").length,
      paused: ops.filter((o) => o.phase === "PAUSED").length,
      complete: ops.filter((o) => o.phase === "COMPLETE").length,
    };
  }
}
