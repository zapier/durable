/**
 * CLI utilities for @zapier/zapier-durable.
 *
 * This module provides CLI-specific exports for integration with zapier-sdk-cli.
 */

// Re-export everything from main module
export * from "../index";

// CLI-specific utilities
export { configureDurable, getConfig, createClient } from "../config";

export { FilesystemClient } from "../clients/filesystem";
export { runTick } from "../runner";

// Helper type for CLI result formatting
export interface DurableRunResult {
  executionId: string;
  status: "running" | "waiting" | "completed" | "failed";
  done: boolean;
  result?: unknown;
  error?: { message: string; name?: string };
  waitingFor?: string[];
}
