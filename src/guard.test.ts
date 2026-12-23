/**
 * Tests for DeterminismGuard.
 */

import { createRequire } from "node:module";
import { createContext, runInContext } from "node:vm";
import { describe, it, expect } from "vitest";
import type { GlobalGuardConfig, ModuleShimConfig } from "./guard";
import {
  DeterminismGuard,
  DeterminismViolation,
  generateShimSource,
  generatePreloadSource,
  guardedImportsPlugin,
} from "./guard";

describe("DeterminismGuard", () => {
  describe("mode tracking", () => {
    it("should have null mode outside context", () => {
      const guard = new DeterminismGuard();
      guard.setLogging(false);
      expect(guard.mode).toBe(null);
    });

    it("should track GUARDED mode", () => {
      const guard = new DeterminismGuard();
      guard.setLogging(false);

      guard.runGuarded(() => {
        expect(guard.mode).toBe("GUARDED");
      });

      expect(guard.mode).toBe(null);
    });

    it("should track nested mode changes", () => {
      const guard = new DeterminismGuard();
      guard.setLogging(false);

      guard.runGuarded(() => {
        expect(guard.mode).toBe("GUARDED");
        guard.runAllowed(() => {
          expect(guard.mode).toBe("ALLOWED");
        });
        expect(guard.mode).toBe("GUARDED");
      });

      expect(guard.mode).toBe(null);
    });
  });

  describe("assert()", () => {
    it("should throw DeterminismViolation in GUARDED mode", () => {
      const guard = new DeterminismGuard();
      guard.setLogging(false);

      expect(() => {
        guard.runGuarded(() => guard.assert("Math.random"));
      }).toThrow(DeterminismViolation);
    });

    it("should NOT throw in ALLOWED mode", () => {
      const guard = new DeterminismGuard();
      guard.setLogging(false);

      expect(() => {
        guard.runAllowed(() => guard.assert("Math.random"));
      }).not.toThrow();
    });

    it("should NOT throw when mode is null", () => {
      const guard = new DeterminismGuard();
      guard.setLogging(false);

      expect(() => {
        guard.assert("Math.random");
      }).not.toThrow();
    });
  });

  describe("violation callback", () => {
    it("should call violation callback before throwing", () => {
      const guard = new DeterminismGuard();
      guard.setLogging(false);

      let callbackInvoked = false;
      let callbackError: DeterminismViolation | null = null;

      guard.setViolationCallback((error) => {
        callbackInvoked = true;
        callbackError = error;
      });

      try {
        guard.runGuarded(() => guard.assert("Math.random"));
      } catch {
        // Expected
      }

      expect(callbackInvoked).toBe(true);
      expect(callbackError).toBeInstanceOf(DeterminismViolation);
      expect((callbackError as DeterminismViolation | null)?.message).toContain(
        "Math.random",
      );
    });
  });

  describe("wrap()", () => {
    it("should wrap function with guard assertion", () => {
      const guard = new DeterminismGuard();
      guard.setLogging(false);

      const original = () => 42;
      const wrapped = guard.wrap("test-api", original);

      // Should work in ALLOWED mode
      const result = guard.runAllowed(() => wrapped());
      expect(result).toBe(42);

      // Should throw in GUARDED mode
      expect(() => {
        guard.runGuarded(() => wrapped());
      }).toThrow(DeterminismViolation);
    });
  });

  describe("installGlobalGuards()", () => {
    it("should process global guard configs", () => {
      const guard = new DeterminismGuard();
      guard.setLogging(false);

      const customGlobals: GlobalGuardConfig[] = [{ path: "Math.random" }];

      const originalRandom = Math.random;
      guard.installGlobalGuards(customGlobals);

      let error: Error | null = null;
      try {
        guard.runGuarded(() => Math.random());
      } catch (e) {
        error = e as Error;
      }

      Math.random = originalRandom;

      expect(error).not.toBe(null);
      expect(error?.message).toContain("Move this call into a step");
    });

    it("should be idempotent (multiple calls are safe)", () => {
      const guard = DeterminismGuard.instance;
      guard.setLogging(false);
      guard.initGlobal();

      // Install guards multiple times - should not cause stack overflow
      guard.installGlobalGuards([{ path: "Date" }]);
      guard.installGlobalGuards([{ path: "Date" }]);
      guard.installGlobalGuards([{ path: "Date" }]);

      // Date.now should still work in ALLOWED mode
      let dateWorked = false;
      guard.runAllowed(() => {
        const now = Date.now();
        dateWorked = typeof now === "number" && now > 0;
      });

      expect(dateWorked).toBe(true);

      // Should throw in GUARDED mode
      let threwInGuarded = false;
      try {
        guard.runGuarded(() => Date.now());
      } catch (e) {
        threwInGuarded = e instanceof DeterminismViolation;
      }

      expect(threwInGuarded).toBe(true);
    });

    it("should allow new Date() in GUARDED mode only when given arguments", () => {
      const guard = DeterminismGuard.instance;
      guard.initGlobal();
      guard.installGlobalGuards([{ path: "Date" }]);

      guard.runGuarded(() => {
        expect(new Date("2026-01-02T03:04:05.000Z").toISOString()).toBe(
          "2026-01-02T03:04:05.000Z",
        );
        expect(new Date(0).getTime()).toBe(0);
        expect(new Date(2026, 0, 2).getDate()).toBe(2);
        expect(new Date(undefined as unknown as string).getTime()).toBeNaN();

        expect(() => new Date()).toThrow(DeterminismViolation);
        expect(() => new Date(Date.now())).toThrow(DeterminismViolation);
        expect(() => Date()).toThrow(DeterminismViolation);
      });
    });
  });

  describe("static configs", () => {
    it("should have NODE_GLOBALS defined", () => {
      expect(DeterminismGuard.NODE_GLOBALS.length).toBeGreaterThan(0);
    });

    it("should have NODE_MODULES defined", () => {
      expect(DeterminismGuard.NODE_MODULES.length).toBeGreaterThan(0);
    });

    it("should have BROWSER_GLOBALS defined", () => {
      expect(DeterminismGuard.BROWSER_GLOBALS.length).toBeGreaterThan(0);
    });

    it("should have CLOUDFLARE_GLOBALS defined", () => {
      expect(DeterminismGuard.CLOUDFLARE_GLOBALS.length).toBeGreaterThan(0);
    });

    it("should include crypto in NODE_MODULES", () => {
      const cryptoConfig = DeterminismGuard.NODE_MODULES.find(
        (m) => m.module === "node:crypto",
      );
      expect(cryptoConfig).toBeDefined();
      expect(cryptoConfig?.guarded).toContain("randomUUID");
    });

    it("should include fs in NODE_MODULES", () => {
      const fsConfig = DeterminismGuard.NODE_MODULES.find(
        (m) => m.module === "node:fs",
      );
      expect(fsConfig).toBeDefined();
    });
  });
});

describe("generateShimSource()", () => {
  it("should generate valid shim source", () => {
    const config: ModuleShimConfig = {
      module: "node:crypto",
      guarded: ["randomUUID", "randomBytes"],
      passthrough: "*",
    };

    const source = generateShimSource(config);

    expect(source).toContain("export function randomUUID");
    expect(source).toContain("export function randomBytes");
    expect(source).toContain("Move this call into a step");
    expect(source).toContain('require("crypto")');
  });
});

describe("generatePreloadSource()", () => {
  it("should generate valid preload source", () => {
    const source = generatePreloadSource({
      globals: [{ path: "Math.random" }],
      modules: [
        { module: "node:crypto", guarded: ["randomUUID"], passthrough: "*" },
      ],
    });

    expect(source).toContain("Math.random");
    expect(source).toContain('require("crypto")');
    expect(source).toContain("AsyncLocalStorage");
    expect(source).toContain("runGuarded");
  });

  it("should allow new Date() in GUARDED mode only when given arguments", () => {
    const source = generatePreloadSource({
      globals: [{ path: "Date" }],
      modules: [],
    });
    const context = createContext({
      require: createRequire(import.meta.url),
      module: { exports: {} },
    });
    runInContext(`var global = globalThis;\n${source}`, context);
    const evaluateGuarded = (code: string) =>
      runInContext(`module.exports.runGuarded(() => ${code})`, context);

    expect(evaluateGuarded("new Date(0).toISOString()")).toBe(
      "1970-01-01T00:00:00.000Z",
    );
    expect(() => evaluateGuarded("new Date()")).toThrow("GUARDED mode");
    expect(() => evaluateGuarded("new Date(Date.now())")).toThrow(
      "GUARDED mode",
    );
  });
});

describe("guardedImportsPlugin()", () => {
  it("should return plugin with correct name", () => {
    const plugin = guardedImportsPlugin({
      modules: [
        { module: "node:crypto", guarded: ["randomUUID"], passthrough: "*" },
      ],
    });

    expect(plugin.name).toBe("determinism-guard");
    expect(typeof plugin.setup).toBe("function");
  });
});
