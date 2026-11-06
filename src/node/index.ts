/**
 * @zapier/zapier-durable/node
 *
 * Node-only subpath: environment-driven configuration, filesystem adapter,
 * and the createClient() factory that reads from process.env.
 *
 * This subpath contains Node-specific adapters and config that read from
 * the filesystem, environment variables, and os.homedir().
 */

// Configuration (reads from process.env, os.homedir)
export {
  getConfig,
  configureDurable,
  resetConfig,
  createClient,
} from "../config";
export type { DurableConfig, AdapterType } from "../config";

// Filesystem adapter (uses node:fs, node:path)
export { FilesystemClient } from "../clients/filesystem";
export type { FilesystemClientOptions } from "../clients/filesystem";
