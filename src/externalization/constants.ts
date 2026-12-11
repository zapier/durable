/**
 * SDK-side mirror of the server's wire-protocol constants for externalized
 * step results — header name, capability label, sentinel prefix, and the
 * list of operation fields the server may externalize. Drift between
 * client and server here silently breaks the contract.
 */

export const SENTINEL_PREFIX = "zd-ext:v1:";

export const CAPABILITY_HEADER = "x-zapier-durable-capabilities";
// Repo lint disallows digits in ALL_CAPS const names; PascalCase keeps the
// version in the identifier so the server's `CAPABILITY_PRESIGNED_V1` and
// the SDK constant grep for the same wire value.
export const CapabilityPresignedV1 = "presigned-result-v1";
// Tells the server that this SDK ends a tick without releasing the execution
// when a stored result cannot be read for a reason that may pass, so the
// server can retry the tick.
export const CapabilityDeferredReadRetryV1 = "deferred-read-retry-v1";

// The `code` of the 500 that `fetch_deferred` answers when the server read a
// stored result and its bytes failed the checksum or would not decode. The
// server sends it only to a client that advertises
// `CapabilityDeferredReadRetryV1`.
export const STORED_RESULT_CORRUPT_CODE = "stored-result-corrupt";

/**
 * Operation fields the server may externalize. The SDK scans each of these
 * on every checkout-response operation for sentinel-prefixed strings. Mirror
 * any additions on the server side (`DEFERRABLE_FIELDS`) here.
 */
export const DEFERRABLE_FIELDS = ["result"] as const;
export type DeferrableField = (typeof DEFERRABLE_FIELDS)[number];

/** Cheap shape check; does not verify the HMAC (the SDK has no key for that). */
export function isSentinelPrefix(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(SENTINEL_PREFIX);
}
