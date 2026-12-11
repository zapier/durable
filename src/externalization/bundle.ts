/**
 * Fetch + verify + decompress an externalized result bundle from S3.
 *
 * Verification order matters: SHA-256 over the raw compressed bytes runs
 * BEFORE decompression begins, so mismatched bytes never reach the
 * decompressor.
 *
 * `block.envelope_sig` is currently unverified — the SDK has no copy of
 * the server-side signing key. Integrity rests on the SHA-256 binding
 * plus TLS and S3 SigV4 on the presigned URL.
 */
import type { PresignedBlock } from "../types";
import { ResultCorruptError, ResultNotFoundError } from "../errors";
import { decompressZstd } from "./decompress";

/** S3 GET timeout. Well below the 15-min lease TTL; generous for a few-MB bundle. */
const s3FetchTimeoutMs = 15_000;

/**
 * Slack added to the server-signed `uncompressed_size` when capping the
 * decompressor. Covers small length-encoding variance and gives the
 * native streaming path enough room to read the final chunk before
 * hitting the cap.
 */
const UNCOMPRESSED_SLACK_BYTES = 64;

/**
 * Absolute ceiling on the decompressed bundle, independent of the
 * server-supplied `uncompressed_size`. Mirrors the backend's 10 MB
 * write cap. Until `envelope_sig` is verified end-to-end, treat the
 * `uncompressed_size` value as untrusted (a TLS-MITM or buggy upstream
 * could supply NaN, a negative number, or MAX_SAFE_INTEGER, all of
 * which would silently disable the cap). Clamp to this ceiling.
 */
const MAX_ALLOWED_BUNDLE_BYTES = 10 * 1024 * 1024;

/**
 * Internal control-flow signal: the presigned path is unusable (URL
 * returned 403/expired, network error, or the bytes failed integrity
 * verification before they were inspected enough to call them corrupt).
 * The resolver catches this and falls back to `fetchDeferred`.
 *
 * Shape mirrors `ZapierSignal` (name, code) per Rule 12; the abstract
 * base will follow when the whole `zapier-durable/errors.ts` module
 * migrates to `ZapierError`/`ZapierSignal`.
 */
export class ZapierPresignedUnavailableSignal extends Error {
  readonly name = "ZapierPresignedUnavailableSignal";
  readonly code = "ZAPIER_PRESIGNED_UNAVAILABLE" as const;
  readonly status: number | "network" | "expired";
  constructor(status: number | "network" | "expired", message: string) {
    super(message);
    this.status = status;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface BundleFetchScope {
  executionId: string;
  operationId: string;
  correlationId?: string;
}

/** Materialized bag of deferrable fields for one operation, post-decode. */
export type FetchedBundleFields = Record<string, unknown>;

/**
 * Resolve a presigned block to its materialized field bag.
 *
 * Throws:
 *   - `ZapierPresignedUnavailableSignal` — URL returned 403, expired before we
 *     could request, the network call failed, or the connection dropped
 *     before the body was fully read. Caller should fall back to
 *     `fetchDeferred`.
 *   - `ResultNotFoundError` — URL returned 404. S3 object missing
 *     (lifecycle expiration, GDPR purge, writer/reader inconsistency), or
 *     the URL was signed for the wrong bucket. Caller should fall back to
 *     `fetchDeferred`.
 *   - `ResultCorruptError` — checksum mismatch or decompression failure.
 *     For the kinds `checksum_mismatch` and `decompress_error` the caller
 *     should fall back to `fetchDeferred`, where the server decodes.
 *
 * The `fetch` parameter is injectable for tests; defaults to global fetch.
 */
export async function fetchAndDecodeBundle(
  block: PresignedBlock,
  scope: BundleFetchScope,
  fetchImpl: typeof fetch = fetch,
): Promise<FetchedBundleFields> {
  const expiresMs = Date.parse(block.expires_at);
  if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
    throw new ZapierPresignedUnavailableSignal(
      "expired",
      "Presigned URL expires_at is missing, invalid, or in the past",
    );
  }

  // Bound the S3 GET so a single stalled connection can't hold the
  // checkout (and the lease) hostage. 15s is well under the 15-min lease
  // TTL and generous for any reasonable bundle size + S3 latency budget.
  let response: Response;
  try {
    response = await fetchImpl(block.url, {
      signal: AbortSignal.timeout(s3FetchTimeoutMs),
    });
  } catch (cause) {
    throw new ZapierPresignedUnavailableSignal(
      "network",
      `S3 GET failed: ${(cause as Error)?.message ?? "network error"}`,
    );
  }

  if (response.status === 403) {
    throw new ZapierPresignedUnavailableSignal(
      403,
      "S3 returned 403 (likely expired or revoked presigned URL)",
    );
  }
  if (response.status === 404) {
    throw new ResultNotFoundError(
      "Externalized result object missing from S3",
      {
        executionId: scope.executionId,
        operationId: scope.operationId,
        correlationId: scope.correlationId,
      },
    );
  }
  if (!response.ok) {
    throw new ZapierPresignedUnavailableSignal(
      response.status,
      `Unexpected S3 status ${response.status}`,
    );
  }

  let body: ArrayBuffer;
  try {
    body = await response.arrayBuffer();
  } catch (cause) {
    throw new ZapierPresignedUnavailableSignal(
      "network",
      `S3 body read failed: ${(cause as Error)?.message ?? "network error"}`,
    );
  }
  const compressed = new Uint8Array(body);

  // Wire format is `sha256:<base64-of-32-byte-digest>`. Compare base64
  // strings directly — constant-time isn't load-bearing here (no HMAC),
  // so a length-equal byte compare adds no security.
  const expectedSig = parseSha256Checksum(block.compressed_checksum);
  if (expectedSig === null) {
    throw new ResultCorruptError(
      `Malformed compressed_checksum: ${block.compressed_checksum}`,
      {
        kind: "checksum_mismatch",
        executionId: scope.executionId,
        operationId: scope.operationId,
        correlationId: scope.correlationId,
      },
    );
  }
  const actualSig = await sha256Base64(compressed);
  if (actualSig !== expectedSig) {
    throw new ResultCorruptError("Bundle SHA-256 mismatch", {
      kind: "checksum_mismatch",
      executionId: scope.executionId,
      operationId: scope.operationId,
      correlationId: scope.correlationId,
    });
  }

  // Validate `uncompressed_size` before deriving the cap. The wire
  // value is typed `number` but is untrusted until `envelope_sig` is
  // verified, so a non-finite / negative / absurdly-large value would
  // disable the cap entirely. Clamp to MAX_ALLOWED_BUNDLE_BYTES so the
  // ceiling is enforced even if the server contract drifts.
  const declaredSize = block.uncompressed_size;
  if (
    !Number.isInteger(declaredSize) ||
    declaredSize < 0 ||
    declaredSize > MAX_ALLOWED_BUNDLE_BYTES
  ) {
    throw new ResultCorruptError(
      `Invalid uncompressed_size: ${String(declaredSize)}`,
      {
        kind: "decompress_error",
        executionId: scope.executionId,
        operationId: scope.operationId,
        correlationId: scope.correlationId,
      },
    );
  }

  let uncompressed: Uint8Array;
  try {
    uncompressed = await decompressZstd(compressed, {
      maxUncompressedBytes: declaredSize + UNCOMPRESSED_SLACK_BYTES,
    });
  } catch (cause) {
    throw new ResultCorruptError(
      `zstd decompression failed: ${(cause as Error)?.message ?? "unknown"}`,
      {
        kind: "decompress_error",
        executionId: scope.executionId,
        operationId: scope.operationId,
        correlationId: scope.correlationId,
      },
    );
  }

  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(uncompressed);
    const parsed = JSON.parse(text);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      throw new Error("Bundle root is not a JSON object");
    }
    return parsed as FetchedBundleFields;
  } catch (cause) {
    throw new ResultCorruptError(
      `Bundle JSON decode failed: ${(cause as Error)?.message ?? "unknown"}`,
      {
        kind: "decompress_error",
        executionId: scope.executionId,
        operationId: scope.operationId,
        correlationId: scope.correlationId,
      },
    );
  }
}

/**
 * SHA-256 over `bytes` returning standard base64. The server emits the
 * digest as `sha256:<base64>` on the wire (see `mintPresignedBlock`),
 * so we encode our local digest the same way for a direct string compare.
 */
async function sha256Base64(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return uint8ToBase64(new Uint8Array(digest));
}

/**
 * Validate and unwrap a `sha256:<base64>` checksum. Returns the base64
 * portion on success, `null` on any structural problem. Strict — the
 * server contract is exact.
 */
function parseSha256Checksum(value: string): string | null {
  const prefix = "sha256:";
  if (!value.startsWith(prefix)) return null;
  const sig = value.slice(prefix.length);
  // SHA-256 is 32 bytes; base64 of 32 bytes is 44 chars including one `=`.
  if (sig.length !== 44) return null;
  return sig;
}

/**
 * Base64-encode bytes without depending on Node's `Buffer` (browser-safe).
 * `btoa` accepts only Latin-1 strings, so we build the string byte-by-byte.
 */
function uint8ToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}
