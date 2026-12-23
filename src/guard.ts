/**
 * Determinism Guard
 *
 * Provides runtime protection against non-deterministic API usage
 * outside of steps. Uses AsyncLocalStorage for mode tracking.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";
import * as path from "node:path";

// ============================================================================
//  CONFIGURATION SCHEMA
// ============================================================================

/**
 * Kind of global to patch - affects how patching works.
 */
type GlobalKind = "function" | "constructor" | "method" | "getter";

/**
 * Configuration for a global property to guard.
 */
export interface GlobalGuardConfig {
  /** Path to the global (e.g., "Math.random", "Date.now", "fetch") */
  path: string;
  /** Kind of global - affects patching strategy */
  kind?: GlobalKind;
  /** Custom guard function (optional, defaults to standard assert) */
  guard?: (guard: DeterminismGuard) => (...args: unknown[]) => unknown;
}

/**
 * Configuration for a module to shim.
 */
export interface ModuleShimConfig {
  /** Primary module specifier (e.g., "node:crypto") */
  module: string;
  /** Additional specifiers to match (e.g., ["crypto"] for bare import) */
  match?: string[];
  /** Functions to guard (calls assert before invoking) */
  guarded: string[];
  /** Functions to pass through unchanged (or "*" for all others) */
  passthrough: string[] | "*";
}

/**
 * Full configuration for the determinism guard system.
 */
export interface DeterminismGuardConfig {
  globals: GlobalGuardConfig[];
  modules: ModuleShimConfig[];
}

// ============================================================================
//  DEFAULT CONFIGURATIONS
// ============================================================================

export const NODE_GLOBALS: GlobalGuardConfig[] = [
  // Random
  { path: "Math.random", kind: "method" },

  // Time - Date proxy handles Date(), new Date() with no arguments, AND Date.now()
  { path: "Date", kind: "constructor" },
  // NOTE: Date.now is NOT listed separately - it's handled by the Date proxy

  // Network
  { path: "fetch", kind: "function" },

  // Timers
  { path: "setTimeout", kind: "function" },
  { path: "setInterval", kind: "function" },
  { path: "setImmediate", kind: "function" },

  // High-resolution time
  { path: "performance.now", kind: "method" },
  { path: "performance.timeOrigin", kind: "getter" },

  // Process (node-specific, guarded at global level)
  { path: "process.hrtime", kind: "method" },
  { path: "process.hrtime.bigint", kind: "method" },
  { path: "process.uptime", kind: "method" },
  { path: "process.pid", kind: "getter" },
];

export const NODE_MODULES: ModuleShimConfig[] = [
  // Crypto - random functions
  {
    module: "node:crypto",
    match: ["crypto"],
    guarded: [
      "randomUUID",
      "randomBytes",
      "randomInt",
      "randomFill",
      "randomFillSync",
      "getRandomValues",
    ],
    passthrough: "*",
  },

  // HTTP/HTTPS - network requests
  {
    module: "node:http",
    match: ["http"],
    guarded: ["request", "get", "createServer"],
    passthrough: "*",
  },
  {
    module: "node:https",
    match: ["https"],
    guarded: ["request", "get", "createServer"],
    passthrough: "*",
  },

  // Timers
  {
    module: "node:timers",
    match: ["timers"],
    guarded: ["setTimeout", "setInterval", "setImmediate"],
    passthrough: "*",
  },

  // File system - external state
  {
    module: "node:fs",
    match: ["fs"],
    guarded: [
      "readFile",
      "readFileSync",
      "writeFile",
      "writeFileSync",
      "readdir",
      "readdirSync",
      "stat",
      "statSync",
      "access",
      "accessSync",
    ],
    passthrough: "*",
  },
  {
    module: "node:fs/promises",
    match: ["fs/promises"],
    guarded: ["readFile", "writeFile", "readdir", "stat", "access"],
    passthrough: "*",
  },

  // DNS - network lookups
  {
    module: "node:dns",
    match: ["dns"],
    guarded: ["lookup", "resolve", "resolve4", "resolve6"],
    passthrough: "*",
  },

  // Child process - external execution
  {
    module: "node:child_process",
    match: ["child_process"],
    guarded: ["exec", "execSync", "spawn", "spawnSync", "fork", "execFile"],
    passthrough: "*",
  },

  // Net - raw sockets
  {
    module: "node:net",
    match: ["net"],
    guarded: ["connect", "createConnection", "createServer"],
    passthrough: "*",
  },

  // Performance hooks
  {
    module: "node:perf_hooks",
    match: ["perf_hooks"],
    guarded: ["performance"],
    passthrough: "*",
  },
];

export const BROWSER_GLOBALS: GlobalGuardConfig[] = [
  { path: "Math.random", kind: "method" },
  { path: "Date", kind: "constructor" },
  { path: "Date.now", kind: "method" },
  { path: "fetch", kind: "function" },
  { path: "setTimeout", kind: "function" },
  { path: "setInterval", kind: "function" },
  { path: "crypto.getRandomValues", kind: "method" },
  { path: "crypto.randomUUID", kind: "method" },
];

export const CLOUDFLARE_GLOBALS: GlobalGuardConfig[] = [
  { path: "Math.random", kind: "method" },
  { path: "Date", kind: "constructor" },
  { path: "Date.now", kind: "method" },
  { path: "fetch", kind: "function" },
  { path: "setTimeout", kind: "function" },
  { path: "crypto.getRandomValues", kind: "method" },
];

// ============================================================================
//  CORE GUARD
// ============================================================================

/** Symbol key for marking functions as already patched */
const PATCHED_SYMBOL = Symbol.for("@zapier/determinism-guard/patched");

/** Symbol key for storing the true original Date constructor */
const ORIGINAL_DATE_SYMBOL = Symbol.for(
  "@zapier/determinism-guard/original-date",
);

type Mode = "GUARDED" | "ALLOWED";

interface Store {
  readonly stack: readonly Mode[];
}

export class DeterminismViolation extends Error {
  constructor(api: string) {
    super(
      `Non-deterministic API "${api}" called in GUARDED mode. Move this call into a step.`,
    );
    this.name = "DeterminismViolation";
  }
}

/** Global symbol key for guard singleton - avoids duplicate package issues */
const GUARD_SYMBOL_KEY = "@zapier/determinism-guard";

export class DeterminismGuard {
  private als = new AsyncLocalStorage<Store>();
  private logging = false;
  private violationCallback?: (error: DeterminismViolation) => void;

  // Singleton via global symbol - survives duplicate package instances
  private static _instance: DeterminismGuard;
  static get instance(): DeterminismGuard {
    // Check global symbol first (set by initGlobal or preload)
    const global = (globalThis as any)[Symbol.for(GUARD_SYMBOL_KEY)];
    if (global?.instance) {
      return global.instance;
    }
    // Fallback to module-level singleton
    if (!DeterminismGuard._instance) {
      DeterminismGuard._instance = new DeterminismGuard();
    }
    return DeterminismGuard._instance;
  }

  /**
   * Initialize global symbol for shims to find us.
   * Call this once at startup (SDK does this automatically).
   * This ensures shims work even with duplicate package copies.
   */
  initGlobal(): void {
    const sym = Symbol.for(GUARD_SYMBOL_KEY);
    (globalThis as any)[sym] = {
      instance: this,
      mode: null as Mode | null,
      assert: this.assert.bind(this),
    };
    // Keep mode getter updated
    Object.defineProperty((globalThis as any)[sym], "mode", {
      get: () => this.mode,
    });
  }

  // Default configs (exported as static data for ESLint plugins to consume)
  static readonly NODE_GLOBALS = NODE_GLOBALS;
  static readonly NODE_MODULES = NODE_MODULES;
  static readonly BROWSER_GLOBALS = BROWSER_GLOBALS;
  static readonly CLOUDFLARE_GLOBALS = CLOUDFLARE_GLOBALS;

  setLogging(enabled: boolean): void {
    this.logging = enabled;
  }

  /**
   * Set a callback to be invoked when a violation is detected.
   * Called BEFORE the error is thrown, allowing the SDK to signal
   * a race condition even if user code catches the error.
   */
  setViolationCallback(
    cb: ((error: DeterminismViolation) => void) | undefined,
  ): void {
    this.violationCallback = cb;
  }

  get mode(): Mode | null {
    const store = this.als.getStore();
    if (!store || store.stack.length === 0) return null;
    return store.stack[store.stack.length - 1];
  }

  runGuarded<T>(fn: () => T): T {
    return this.runWithMode("GUARDED", fn);
  }

  runAllowed<T>(fn: () => T): T {
    return this.runWithMode("ALLOWED", fn);
  }

  private runWithMode<T>(mode: Mode, fn: () => T): T {
    const parent = this.als.getStore();
    const stack = parent ? [...parent.stack, mode] : [mode];
    this.log(`-> ${mode} (depth ${stack.length})`);
    try {
      return this.als.run({ stack }, fn);
    } finally {
      this.log(`<- ${mode} (depth ${stack.length})`);
    }
  }

  assert(api: string): void {
    if (this.mode === "GUARDED") {
      this.log(`BLOCKED: ${api}`);
      const error = new DeterminismViolation(api);
      this.violationCallback?.(error); // Signal before throwing
      throw error;
    }
    this.log(`allowed: ${api}`);
  }

  wrap<T extends (...args: unknown[]) => unknown>(api: string, fn: T): T {
    const self = this;
    return function (this: unknown, ...args: unknown[]) {
      self.assert(api);
      return fn.apply(this, args);
    } as T;
  }

  // -------------------------------------------------------------------------
  // EXTENSIBLE GLOBAL PATCHING
  // -------------------------------------------------------------------------

  installGlobalGuards(configs: GlobalGuardConfig[] = NODE_GLOBALS): void {
    // Idempotent: each global is tagged with PATCHED_SYMBOL to prevent double-wrapping.
    for (const config of configs) {
      this.patchGlobal(config);
    }
    this.log(`Processed ${configs.length} global guard configs`);
  }

  private patchGlobal(config: GlobalGuardConfig): void {
    const { path: apiPath, guard: customGuard } = config;
    const parts = apiPath.split(".");

    // Special case for Date constructor
    if (apiPath === "Date") {
      this.patchDateConstructor();
      return;
    }

    // Safety: Date.now is handled by the Date proxy - patching it separately causes recursion
    if (apiPath === "Date.now") {
      this.log(`Skipping Date.now (handled by Date proxy)`);
      return;
    }

    if (parts.length === 1) {
      const name = parts[0];
      const current = (globalThis as Record<string, unknown>)[name];
      if (typeof current === "function") {
        // Skip if already patched (idempotent)
        if ((current as any)[PATCHED_SYMBOL] === apiPath) {
          this.log(`Skipping ${apiPath} (already patched)`);
          return;
        }

        let wrapped: (...args: unknown[]) => unknown;
        if (customGuard) {
          wrapped = customGuard(this) as (...args: unknown[]) => unknown;
        } else {
          wrapped = this.wrap(
            apiPath,
            current as (...args: unknown[]) => unknown,
          );
        }
        (wrapped as any)[PATCHED_SYMBOL] = apiPath;
        (globalThis as Record<string, unknown>)[name] = wrapped;
      }
    } else if (parts.length === 2) {
      const [obj, prop] = parts;
      const target = (
        globalThis as unknown as Record<string, Record<string, unknown>>
      )[obj];
      if (target && typeof target[prop] === "function") {
        const current = target[prop] as (...args: unknown[]) => unknown;
        // Skip if already patched (idempotent)
        if ((current as any)[PATCHED_SYMBOL] === apiPath) {
          this.log(`Skipping ${apiPath} (already patched)`);
          return;
        }

        const wrapped = this.wrap(apiPath, current.bind(target));
        (wrapped as any)[PATCHED_SYMBOL] = apiPath;
        target[prop] = wrapped;
      }
    }
  }

  private patchDateConstructor(): void {
    const self = this;

    // Check if already patched (idempotent)
    const existing = (globalThis as any).Date;
    if (existing && (existing as any)[PATCHED_SYMBOL] === "Date") {
      this.log(`Skipping Date (already patched)`);
      return;
    }

    // Always wrap the TRUE original Date, not the current (possibly proxied) Date.
    // This prevents recursive calls when Date.now() is invoked.
    const OriginalDate: typeof Date =
      (globalThis as any)[ORIGINAL_DATE_SYMBOL] ?? Date;

    // Store the original Date once (survives multiple package copies via Symbol.for)
    if (!(globalThis as any)[ORIGINAL_DATE_SYMBOL]) {
      (globalThis as any)[ORIGINAL_DATE_SYMBOL] = OriginalDate;
    }

    const GuardedDate = new Proxy(OriginalDate, {
      apply(_target, _thisArg, argArray) {
        self.assert("Date()");
        return (OriginalDate as unknown as (...args: unknown[]) => unknown)(
          ...argArray,
        );
      },
      construct(_target, argArray, newTarget) {
        if (argArray.length === 0) self.assert("new Date()");
        return Reflect.construct(OriginalDate, argArray, newTarget);
      },
      get(target, prop, receiver) {
        if (prop === "now") {
          // CRITICAL: Call OriginalDate.now, NOT target.now (which could be patched)
          const fn = () => {
            self.assert("Date.now()");
            return OriginalDate.now();
          };
          (fn as any)[PATCHED_SYMBOL] = "Date.now()";
          return fn;
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    (GuardedDate as any)[PATCHED_SYMBOL] = "Date";
    (globalThis as { Date: typeof Date }).Date = GuardedDate as typeof Date;
  }

  private log(msg: string): void {
    if (this.logging) {
      console.log(`  [guard] ${msg}`);
    }
  }
}

// ============================================================================
//  SHIM GENERATOR
// ============================================================================

/**
 * Generate ESM shim source code.
 * Uses global symbol for guard lookup to avoid duplicate singleton issues
 * when bundlers create multiple copies of the package.
 */
export function generateShimSource(config: ModuleShimConfig): string {
  const { module: moduleName, guarded } = config;
  const requireName = moduleName.replace(/^node:/, "");
  const apiPrefix = requireName;

  // Get all exports from the real module
  let realExports: string[] = [];
  try {
    const req = createRequire(import.meta.url);
    realExports = Object.keys(req(requireName)).filter(
      (k) =>
        !guarded.includes(k) && !k.startsWith("_") && /^[a-zA-Z_$]/.test(k),
    );
  } catch {
    realExports = [];
  }

  return `// Generated shim for ${moduleName}
// Uses global symbol to avoid duplicate singleton issues
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const real = require("${requireName}");

// Guard lookup via global symbol - set by DeterminismGuard.initGlobal()
const GUARD_SYMBOL = Symbol.for("@zapier/determinism-guard");

function getGuard() {
  return globalThis[GUARD_SYMBOL];
}

function assert(api) {
  const guard = getGuard();
  if (guard && guard.mode === "GUARDED") {
    throw new Error(\`Non-deterministic API "\${api}" called in GUARDED mode. Move this call into a step.\`);
  }
}

// Guarded exports
${guarded
  .map(
    (fn) => `
export function ${fn}(...args) {
  assert("${apiPrefix}.${fn}");
  return real.${fn}.apply(real, args);
}`,
  )
  .join("\n")}

// Default export with guarded functions
export default {
  ...real,
${guarded.map((fn) => `  ${fn},`).join("\n")}
};

// Re-export non-guarded items (deterministic functions pass through)
${realExports.map((k) => `export const ${k} = real.${k};`).join("\n")}
`;
}

// ============================================================================
//  ESBUILD PLUGIN
// ============================================================================

interface EsbuildPluginOptions {
  modules?: ModuleShimConfig[];
  shimDir?: string;
  inline?: boolean;
  /** Log every shimmed module to stdout. Default false. */
  verbose?: boolean;
}

export function guardedImportsPlugin(options: EsbuildPluginOptions = {}) {
  const {
    modules = NODE_MODULES,
    shimDir = "./node_modules/.determinism-guard-shims",
    inline = true,
    verbose = false,
  } = options;

  // Build lookup map from all specifiers
  const moduleMap = new Map<string, ModuleShimConfig>();
  for (const config of modules) {
    moduleMap.set(config.module, config);
    if (config.match) {
      for (const alias of config.match) {
        moduleMap.set(alias, config);
      }
    }
    if (config.module.startsWith("node:")) {
      const bare = config.module.slice(5);
      if (!moduleMap.has(bare)) {
        moduleMap.set(bare, config);
      }
    }
  }

  // Build regex from config (not hardcoded)
  const specifiers = Array.from(moduleMap.keys()).map((s) =>
    s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
  );
  const filterRegex = new RegExp(`^(${specifiers.join("|")})$`);

  return {
    name: "determinism-guard",
    setup(build: any) {
      build.onResolve({ filter: filterRegex }, (args: any) => {
        const config = moduleMap.get(args.path);
        if (config) {
          if (verbose) {
            console.log(`[determinism-guard] Shimming: ${args.path}`);
          }
          return {
            path: args.path,
            namespace: "determinism-guard-shim",
          };
        }
        return null;
      });

      build.onLoad(
        { filter: /.*/, namespace: "determinism-guard-shim" },
        (args: any) => {
          const config = moduleMap.get(args.path);
          if (!config) {
            return { contents: `export * from "${args.path}";` };
          }

          if (inline) {
            return {
              contents: generateShimSource(config),
              loader: "js",
            };
          } else {
            const shimPath = path.join(
              shimDir,
              `${config.module.replace("node:", "")}.mjs`,
            );
            return {
              contents: `export * from "${shimPath}";`,
              loader: "js",
              resolveDir: process.cwd(),
            };
          }
        },
      );
    },
  };
}

// ============================================================================
//  CJS PRELOAD GENERATOR
// ============================================================================

export function generatePreloadSource(
  config: {
    globals?: GlobalGuardConfig[];
    modules?: ModuleShimConfig[];
  } = {},
): string {
  const { globals = NODE_GLOBALS, modules = NODE_MODULES } = config;

  return `// Generated determinism guard preload
// Use: NODE_OPTIONS="--require ./preload.cjs" node app.mjs

const { AsyncLocalStorage } = require("node:async_hooks");

const als = new AsyncLocalStorage();

function getMode() {
  const store = als.getStore();
  return store?.stack?.[store.stack.length - 1] ?? null;
}

function assert(api) {
  if (getMode() === "GUARDED") {
    throw new Error(\`Non-deterministic API "\${api}" called in GUARDED mode. Move this call into a step.\`);
  }
}

// Exports for SDK to control mode
module.exports.runGuarded = function(fn) {
  const parent = als.getStore();
  const stack = parent ? [...parent.stack, "GUARDED"] : ["GUARDED"];
  return als.run({ stack }, fn);
};

module.exports.runAllowed = function(fn) {
  const parent = als.getStore();
  const stack = parent ? [...parent.stack, "ALLOWED"] : ["ALLOWED"];
  return als.run({ stack }, fn);
};

module.exports.getMode = getMode;

// ---- GLOBAL PATCHES ----
${globals
  .map((g) => {
    const parts = g.path.split(".");
    if (g.path === "Date") {
      return `
const OriginalDate = Date;
global.Date = new Proxy(OriginalDate, {
  apply(target, thisArg, args) {
    assert("Date()");
    return target(...args);
  },
  construct(target, args, newTarget) {
    if (args.length === 0) assert("new Date()");
    return Reflect.construct(target, args, newTarget);
  },
  get(target, prop, receiver) {
    if (prop === "now") {
      return () => { assert("Date.now()"); return target.now(); };
    }
    return Reflect.get(target, prop, receiver);
  },
});`;
    } else if (parts.length === 1) {
      return `
if (typeof global.${g.path} === "function") {
  const original_${parts[0]} = global.${g.path};
  global.${g.path} = function(...args) {
    assert("${g.path}");
    return original_${parts[0]}.apply(this, args);
  };
}`;
    } else if (parts.length === 2) {
      return `
if (global.${parts[0]} && typeof global.${parts[0]}.${parts[1]} === "function") {
  const original_${parts.join("_")} = global.${parts[0]}.${parts[1]}.bind(global.${parts[0]});
  global.${parts[0]}.${parts[1]} = function(...args) {
    assert("${g.path}");
    return original_${parts.join("_")}(...args);
  };
}`;
    }
    return "";
  })
  .join("\n")}

// ---- MODULE PATCHES ----
${modules
  .map((m) => {
    const requireName = m.module.replace(/^node:/, "");
    const varName = requireName.replace(/[^a-z]/gi, "_");
    return `
try {
  const ${varName} = require("${requireName}");
  ${m.guarded
    .map(
      (fn) => `
  if (typeof ${varName}.${fn} === "function") {
    const original_${varName}_${fn} = ${varName}.${fn};
    ${varName}.${fn} = function(...args) {
      assert("${requireName}.${fn}");
      return original_${varName}_${fn}.apply(this, args);
    };
  }`,
    )
    .join("")}
} catch (e) {}`;
  })
  .join("\n")}
`;
}
