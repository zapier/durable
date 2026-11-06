/**
 * Execution wire versioning.
 *
 * `executions.wire_version` is stamped once by the server as
 * min(server_current, sdk_declared_max) at the execution's first checkout
 * (before any operations exist) and echoed on every checkout thereafter.
 * The SDK dispatches callback-resolution behavior on it: v0 replays the
 * legacy behavior byte-identically; v1 resolves callbacks created with
 * `timeoutSeconds` to a CallbackResult.
 *
 * The server rejects a checkout with 426 wire-version-mismatch when an
 * SDK declares a lower max than the execution's stamped version — that
 * direction is unrecoverable (the SDK cannot know how to replay a newer
 * wire version). The opposite direction is safe: a newer SDK replays older
 * executions under their stamped version.
 *
 * Bump criterion: bump only when an execution created yesterday would
 * observe a different value at the same await under the new code.
 * Wire-protocol additions and new columns don't bump; the CallbackResult
 * wrapper does.
 */

/** Highest execution wire version this SDK understands. */
export const SDK_WIRE_VERSION_MAX = 1;

/**
 * Dedicated header the SDK uses to advertise its max wire version.
 * It rides every request, but the server reads it only at an execution's
 * first checkout, where it negotiates min(server_max, advertised) and
 * stamps `executions.wire_version` once. A later checkout by an SDK whose
 * max is below the stamped version gets a 426 wire-version-mismatch.
 */
export const WIRE_VERSION_HEADER = "x-zapier-durable-wire-version";
