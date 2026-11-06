/**
 * Tests for DormancyTracker and TrackedPromise.
 */

import { describe, it, expect } from "vitest";
import { DormancyTracker, TrackedPromise } from "./dormancy";

describe("DormancyTracker", () => {
  it("should terminate when only WAITING remains", async () => {
    const tracker = new DormancyTracker(10);
    tracker.setLogging(false);

    // Register work - should block termination
    tracker.beginWork("op-1");
    expect(tracker.stats.active).toBe(1);

    // Complete the work
    tracker.complete("op-1");
    expect(tracker.stats.complete).toBe(1);

    // Register a wait
    tracker.registerWait("op-2");
    expect(tracker.stats.registered).toBe(1);

    // Mark it awaited - should trigger termination
    tracker.activateWait("op-2");
    expect(tracker.stats.waiting).toBe(1);

    // Wait for termination
    const result = await Promise.race([
      tracker.termination.then(() => "terminated"),
      new Promise((r) => setTimeout(() => r("timeout"), 100)),
    ]);

    expect(result).toBe("terminated");
  });

  it("should NOT terminate with only REGISTERED", async () => {
    const tracker = new DormancyTracker(10);
    tracker.setLogging(false);

    // Register wait but don't await
    tracker.registerWait("op-1");

    // Wait - should NOT terminate
    const result = await Promise.race([
      tracker.termination.then(() => "terminated"),
      new Promise((r) => setTimeout(() => r("timeout"), 50)),
    ]);

    expect(result).toBe("timeout");
  });

  it("should track by any ID format (IDs are opaque)", async () => {
    const tracker = new DormancyTracker(10);
    tracker.setLogging(false);

    // Use whatever IDs we want - tracker doesn't interpret them
    tracker.beginWork("could-be-a-uuid");
    tracker.registerWait("could-be-a-name");
    tracker.registerWait("could-be-anything-123");

    expect(tracker.stats.active).toBe(1);
    expect(tracker.stats.registered).toBe(2);

    tracker.complete("could-be-a-uuid");
    tracker.activateWait("could-be-a-name");

    const result = await Promise.race([
      tracker.termination.then((r) => r.pendingBlockers),
      new Promise((r) => setTimeout(() => r("timeout"), 50)),
    ]);

    expect(Array.isArray(result)).toBe(true);
    expect(result as string[]).toContain("could-be-a-name");
  });

  it("should cancel termination when new work begins", async () => {
    const tracker = new DormancyTracker(50);
    tracker.setLogging(false);

    // Register and activate a wait
    tracker.registerWait("wait-1");
    tracker.activateWait("wait-1");

    // Start new work before termination settles
    await new Promise((r) => setTimeout(r, 10));
    tracker.beginWork("op-1");

    // Wait - should NOT terminate because work is active
    const result = await Promise.race([
      tracker.termination.then(() => "terminated"),
      new Promise((r) => setTimeout(() => r("timeout"), 100)),
    ]);

    expect(result).toBe("timeout");
  });

  it("should include PAUSED operations in blockers", async () => {
    const tracker = new DormancyTracker(10);
    tracker.setLogging(false);

    tracker.beginWork("op-1");
    tracker.pause("op-1");

    const result = await Promise.race([
      tracker.termination.then((r) => r.pendingBlockers),
      new Promise((r) => setTimeout(() => r("timeout"), 50)),
    ]);

    expect(Array.isArray(result)).toBe(true);
    expect(result as string[]).toContain("op-1");
  });

  it("should resume work correctly", async () => {
    const tracker = new DormancyTracker(50);
    tracker.setLogging(false);

    tracker.beginWork("op-1");
    tracker.pause("op-1");

    // Resume before termination
    await new Promise((r) => setTimeout(r, 10));
    tracker.resumeWork("op-1");

    expect(tracker.stats.active).toBe(1);
    expect(tracker.stats.paused).toBe(0);

    // Should NOT terminate because work is active
    const result = await Promise.race([
      tracker.termination.then(() => "terminated"),
      new Promise((r) => setTimeout(() => r("timeout"), 100)),
    ]);

    expect(result).toBe("timeout");
  });

  describe("ready queue (race disambiguation)", () => {
    it("should release ready operations in sortKey order", async () => {
      const tracker = new DormancyTracker(10);
      tracker.setLogging(false);

      const releaseOrder: string[] = [];

      // Register waits that will need to resolve
      tracker.registerWait("wait-1");
      tracker.registerWait("wait-2");
      tracker.registerWait("wait-3");
      // Keep one wait that never completes so we can terminate
      tracker.registerWait("wait-sentinel");

      // Activate them all
      tracker.activateWait("wait-1");
      tracker.activateWait("wait-2");
      tracker.activateWait("wait-3");
      tracker.activateWait("wait-sentinel");

      // Register ready operations out of order (not the sentinel)
      tracker.registerReady("wait-2", 200, () => {
        releaseOrder.push("wait-2");
        tracker.complete("wait-2");
      });
      tracker.registerReady("wait-1", 100, () => {
        releaseOrder.push("wait-1");
        tracker.complete("wait-1");
      });
      tracker.registerReady("wait-3", 300, () => {
        releaseOrder.push("wait-3");
        tracker.complete("wait-3");
      });

      // Wait for termination (sentinel keeps us in WAITING state)
      const result = await Promise.race([
        tracker.termination,
        new Promise((r) => setTimeout(() => r("timeout"), 500)),
      ]);

      // Should have terminated with sentinel as the blocker
      expect(result).not.toBe("timeout");
      // Should have released in sortKey order
      expect(releaseOrder).toEqual(["wait-1", "wait-2", "wait-3"]);
    });

    it("should stop releasing when new work begins (Promise.race semantics)", async () => {
      const tracker = new DormancyTracker(10);
      tracker.setLogging(false);

      const releaseOrder: string[] = [];

      // Register waits
      tracker.registerWait("callback");
      tracker.registerWait("timeout");

      // Activate them
      tracker.activateWait("callback");
      tracker.activateWait("timeout");

      // Callback is ready first (earlier sortKey)
      tracker.registerReady("callback", 100, () => {
        releaseOrder.push("callback");
        tracker.complete("callback");
        // Simulate user code continuing after race resolves
        tracker.beginWork("user-code");
      });
      tracker.registerReady("timeout", 200, () => {
        releaseOrder.push("timeout");
        tracker.complete("timeout");
      });

      // Wait a bit - callback should release, then user code should prevent termination
      await new Promise((r) => setTimeout(r, 50));

      // Only callback should have released - timeout stays in queue
      expect(releaseOrder).toEqual(["callback"]);
    });

    it("should handle empty ready queue on termination", async () => {
      const tracker = new DormancyTracker(10);
      tracker.setLogging(false);

      // Register and activate a wait with no ready registration
      tracker.registerWait("op-1");
      tracker.activateWait("op-1");

      // Should still terminate normally
      const result = await Promise.race([
        tracker.termination.then(() => "terminated"),
        new Promise((r) => setTimeout(() => r("timeout"), 100)),
      ]);

      expect(result).toBe("terminated");
    });
  });
});

describe("TrackedPromise", () => {
  it("should call onAwaited when .then() is called", () => {
    let awaited = false;
    const inner = new Promise<void>(() => {});
    const tracked = new TrackedPromise(inner, () => {
      awaited = true;
    });

    expect(awaited).toBe(false);
    tracked.then(() => {});
    expect(awaited).toBe(true);
  });

  it("should only call onAwaited once", () => {
    let callCount = 0;
    const inner = new Promise<void>(() => {});
    const tracked = new TrackedPromise(inner, () => {
      callCount++;
    });

    tracked.then(() => {});
    tracked.then(() => {});
    tracked.then(() => {});

    expect(callCount).toBe(1);
  });

  it("should expose isAwaited property", () => {
    const inner = new Promise<void>(() => {});
    const tracked = new TrackedPromise(inner, () => {});

    expect(tracked.isAwaited).toBe(false);
    tracked.then(() => {});
    expect(tracked.isAwaited).toBe(true);
  });

  it("should resolve with inner promise value", async () => {
    let resolve: (value: string) => void;
    const inner = new Promise<string>((r) => {
      resolve = r;
    });
    const tracked = new TrackedPromise(inner, () => {});

    const resultPromise = tracked.then((v) => `got: ${v}`);
    resolve!("hello");

    const result = await resultPromise;
    expect(result).toBe("got: hello");
  });

  it("should support catch", async () => {
    let reject: (error: Error) => void;
    const inner = new Promise<string>((_, r) => {
      reject = r;
    });
    const tracked = new TrackedPromise(inner, () => {});

    const resultPromise = tracked.catch(
      (e) => `caught: ${(e as Error).message}`,
    );
    reject!(new Error("test error"));

    const result = await resultPromise;
    expect(result).toBe("caught: test error");
  });

  it("should support finally", async () => {
    let finallyCalled = false;
    let resolve: (value: string) => void;
    const inner = new Promise<string>((r) => {
      resolve = r;
    });
    const tracked = new TrackedPromise(inner, () => {});

    const resultPromise = tracked.finally(() => {
      finallyCalled = true;
    });
    resolve!("done");

    await resultPromise;
    expect(finallyCalled).toBe(true);
  });
});
