/**
 * Configuration management for the Durable SDK.
 *
 * Environment variables:
 * - ZAPIER_DURABLE_ADAPTER: "filesystem" (default) or "zapier"
 * - ZAPIER_DURABLE_FS_DIR: Directory for filesystem adapter (default: ~/.config/zapier-sdk/durable)
 * - ZAPIER_DURABLE_DETERMINISM_GUARD: "on" (default) or "off"
 * - ZAPIER_DURABLE_API_URL: Base URL for the API (default: https://sdkapi.zapier.com/api/v0/sdk/code-substrate-runner)
 * - ZAPIER_DURABLE_API_JWT: JWT token for API authentication (auto-generated for localhost)
 * - ZAPIER_DURABLE_WAIT_INPROCESS_THRESHOLD_SECONDS: a ctx.wait whose time
 *   remaining at first await is at or below this sleeps in-process instead
 *   of suspending the tick (default: 0, disabled)
 * - ZAPIER_DURABLE_WAIT_INPROCESS_BUDGET_SECONDS: per-tick cap on total
 *   seconds absorbed by in-process waits (default: 120)
 */

import * as os from "node:os";
import * as path from "node:path";
import type { Clock } from "./context";
import type { DurableClient } from "./types";
import { MemoryClient } from "./clients/memory";
import { FilesystemClient } from "./clients/filesystem";
import { RestClient } from "./clients/rest";

/**
 * Get the default durable state directory.
 * Uses ~/.config/zapier-sdk/durable on all platforms.
 */
function getDefaultFsDir(): string {
  return path.join(os.homedir(), ".config", "zapier-sdk", "durable");
}

export type AdapterType = "filesystem" | "zapier" | "memory";

export interface DurableConfig {
  /** Adapter type: "filesystem", "zapier", or "memory" */
  adapter: AdapterType;
  /** Directory for filesystem adapter */
  fsDir: string;
  /** Enable determinism guard */
  guardEnabled: boolean;
  /** Base URL for Zapier API */
  apiUrl: string;
  /** JWT token for Zapier API */
  apiToken?: string;
  /** Enable debug logging */
  logging: boolean;
  /**
   * A wait is always journaled pending at the call. If the time remaining
   * until resume_at is at or below this threshold when the wait is first
   * awaited, it sleeps out the remainder in-process and journals completed
   * instead of suspending. 0 disables in-process waits (the default).
   */
  waitInProcessThresholdSeconds: number;
  /**
   * Per-tick cap on total seconds absorbed by in-process waits. Once a
   * tick's cumulative in-process sleep would exceed this, further waits
   * fall back to the checkpoint-and-suspend path even if under threshold.
   */
  waitInProcessBudgetSeconds: number;
}

// Global config singleton
let globalConfig: DurableConfig | null = null;

/**
 * Get configuration from environment variables.
 */
function getConfigFromEnv(): DurableConfig {
  const adapter = (process.env.ZAPIER_DURABLE_ADAPTER ??
    "filesystem") as AdapterType;
  const fsDir = process.env.ZAPIER_DURABLE_FS_DIR ?? getDefaultFsDir();
  const guardEnabled = process.env.ZAPIER_DURABLE_DETERMINISM_GUARD !== "off";
  const apiUrl =
    process.env.ZAPIER_DURABLE_API_URL ??
    "https://sdkapi.zapier.com/api/v0/sdk/code-substrate-runner";
  // New name: ZAPIER_DURABLE_API_JWT, old name kept for backwards compat
  const apiToken =
    process.env.ZAPIER_DURABLE_API_JWT ?? process.env.ZAPIER_DURABLE_API_TOKEN;
  const logging = process.env.ZAPIER_DURABLE_DEBUG === "true";

  const parsedThreshold = parseInt(
    process.env.ZAPIER_DURABLE_WAIT_INPROCESS_THRESHOLD_SECONDS ?? "",
    10,
  );
  const waitInProcessThresholdSeconds =
    Number.isFinite(parsedThreshold) && parsedThreshold >= 1
      ? parsedThreshold
      : 0;

  const parsedBudget = parseInt(
    process.env.ZAPIER_DURABLE_WAIT_INPROCESS_BUDGET_SECONDS ?? "",
    10,
  );
  const waitInProcessBudgetSeconds =
    Number.isFinite(parsedBudget) && parsedBudget >= 1 ? parsedBudget : 120;

  return {
    adapter,
    fsDir,
    guardEnabled,
    apiUrl,
    apiToken,
    logging,
    waitInProcessThresholdSeconds,
    waitInProcessBudgetSeconds,
  };
}

/**
 * Get current configuration. If not explicitly set, reads from environment.
 */
export function getConfig(): DurableConfig {
  if (!globalConfig) {
    globalConfig = getConfigFromEnv();
  }
  return globalConfig;
}

/**
 * Set global configuration. Call this at startup if you need custom config.
 */
export function configureDurable(
  config: Partial<DurableConfig>,
): DurableConfig {
  const defaults = getConfigFromEnv();
  globalConfig = {
    ...defaults,
    ...config,
  };
  return globalConfig;
}

/**
 * Reset configuration to defaults (mainly for testing).
 */
export function resetConfig(): void {
  globalConfig = null;
}

/**
 * Create a DurableClient based on current configuration.
 */
export function createClient(
  configOverrides?: Partial<DurableConfig>,
  clientOptions?: {
    /** Client-side clock injection is intended for local adapters (memory,
     *  filesystem) and tests; pass the same instance to runTick /
     *  DurableCallOptions for deterministic timing. The zapier adapter does
     *  not receive it. */
    clock?: Clock;
  },
): DurableClient {
  const config = configOverrides
    ? { ...getConfig(), ...configOverrides }
    : getConfig();

  switch (config.adapter) {
    case "memory":
      const memClient = new MemoryClient({ clock: clientOptions?.clock });
      memClient.setLogging(config.logging);
      return memClient;

    case "filesystem":
      const fsClient = new FilesystemClient({
        baseDir: config.fsDir,
        logging: config.logging,
        clock: clientOptions?.clock,
      });
      return fsClient;

    case "zapier":
      return new RestClient({
        baseUrl: config.apiUrl,
        token: config.apiToken,
        logging: config.logging,
      });

    default:
      throw new Error(`Unknown adapter type: ${config.adapter}`);
  }
}
