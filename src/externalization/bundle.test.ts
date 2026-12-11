import { describe, it, expect, vi } from "vitest";
import crypto from "node:crypto";
import {
  fetchAndDecodeBundle,
  ZapierPresignedUnavailableSignal,
} from "./bundle";
import { ResultNotFoundError } from "../errors";
import type { PresignedBlock } from "../types";

/**
 * Pre-computed zstd-compressed fixture. Avoids `zlib.zstdCompressSync`
 * which is Node 24+. Generated once from the JSON below; bytes are
 * deterministic for the given zstd version.
 *   JSON      : {"result":{"value":42,"nested":{"ok":true}}}
 *   sha256:b64 : E4csnohfB1XQ0Fv9phSkcealkCe1KXWGc2moFTJd8s4=
 */
const FIXTURE_FIELDS = { result: { value: 42, nested: { ok: true } } };
const FIXTURE_COMPRESSED =
  "KLUv/SAsYQEAeyJyZXN1bHQiOnsidmFsdWUiOjQyLCJuZXN0ZWQiOnsib2siOnRydWV9fX0=";

function fixtureBundle(): { compressed: Uint8Array; checksum: string } {
  const compressed = Uint8Array.from(Buffer.from(FIXTURE_COMPRESSED, "base64"));
  const checksum = `sha256:${crypto
    .createHash("sha256")
    .update(compressed)
    .digest("base64")}`;
  return { compressed, checksum };
}

function makeBlock(overrides: Partial<PresignedBlock> = {}): PresignedBlock {
  return {
    url: "https://s3.example.com/bundle.zst",
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    compressed_checksum: "deadbeef",
    compressed_size: 1,
    uncompressed_size: 1,
    compression: "zstd",
    compression_level: 3,
    zstd_version: "1.5.6",
    envelope_sig: "ignored-at-v1",
    ...overrides,
  };
}

function okResponse(bytes: Uint8Array): Response {
  return new Response(bytes, { status: 200 });
}

const scope = { executionId: "exec-1", operationId: "op-1" };

describe("fetchAndDecodeBundle", () => {
  it("happy path: fetch → sha256 → fzstd → JSON", async () => {
    const { compressed, checksum } = fixtureBundle();
    const block = makeBlock({ compressed_checksum: checksum });
    const fetchImpl = vi.fn().mockResolvedValue(okResponse(compressed));

    const out = await fetchAndDecodeBundle(block, scope, fetchImpl);

    expect(out).toEqual(FIXTURE_FIELDS);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(fetchImpl.mock.calls[0][0]).toBe(block.url);
    expect(fetchImpl.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("wire format contract: accepts `sha256:<base64>` (server's exact encoding)", async () => {
    // Server contract: the checkout response re-encodes the sentinel's hex
    // sha256 (`cs`) as base64 with a `sha256:` prefix. Compute that exact
    // transformation here so a server change away from this shape fails
    // loudly instead of silently regressing to an SDK guess.
    const { compressed, checksum } = fixtureBundle();
    const sentinelCsHex = crypto
      .createHash("sha256")
      .update(compressed)
      .digest("hex");
    const wireChecksum = `sha256:${Buffer.from(sentinelCsHex, "hex").toString(
      "base64",
    )}`;
    expect(wireChecksum).toBe(checksum); // belt-and-suspenders contract pin
    const block = makeBlock({ compressed_checksum: wireChecksum });
    const fetchImpl = vi.fn().mockResolvedValue(okResponse(compressed));

    await expect(
      fetchAndDecodeBundle(block, scope, fetchImpl),
    ).resolves.toEqual(FIXTURE_FIELDS);
  });

  it("rejects raw hex checksum (legacy/incorrect format)", async () => {
    const { compressed, checksum } = fixtureBundle();
    // Strip the `sha256:` prefix and base64-decode-then-rehex to simulate
    // the bug we just fixed (raw hex being put on the wire).
    const hex = Buffer.from(
      checksum.slice("sha256:".length),
      "base64",
    ).toString("hex");
    const block = makeBlock({ compressed_checksum: hex });
    const fetchImpl = vi.fn().mockResolvedValue(okResponse(compressed));

    await expect(
      fetchAndDecodeBundle(block, scope, fetchImpl),
    ).rejects.toMatchObject({
      name: "ResultCorruptError",
      kind: "checksum_mismatch",
    });
  });

  it("rejects expired block before any fetch", async () => {
    const block = makeBlock({
      expires_at: new Date(Date.now() - 1).toISOString(),
    });
    const fetchImpl = vi.fn();

    await expect(fetchAndDecodeBundle(block, scope, fetchImpl)).rejects.toThrow(
      ZapierPresignedUnavailableSignal,
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("malformed expires_at (NaN) is treated as expired, not a no-op", async () => {
    const block = makeBlock({ expires_at: "not-a-date" });
    const fetchImpl = vi.fn();

    await expect(
      fetchAndDecodeBundle(block, scope, fetchImpl),
    ).rejects.toMatchObject({
      name: "ZapierPresignedUnavailableSignal",
      status: "expired",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("403 → ZapierPresignedUnavailableSignal (caller falls back)", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response("", { status: 403 }));

    await expect(
      fetchAndDecodeBundle(makeBlock(), scope, fetchImpl),
    ).rejects.toMatchObject({
      name: "ZapierPresignedUnavailableSignal",
      status: 403,
    });
  });

  it("404 → ResultNotFoundError", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response("", { status: 404 }));

    await expect(
      fetchAndDecodeBundle(makeBlock(), scope, fetchImpl),
    ).rejects.toBeInstanceOf(ResultNotFoundError);
  });

  it("network error → ZapierPresignedUnavailableSignal", async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error("ECONNRESET"));

    await expect(
      fetchAndDecodeBundle(makeBlock(), scope, fetchImpl),
    ).rejects.toMatchObject({
      name: "ZapierPresignedUnavailableSignal",
      status: "network",
    });
  });

  it("connection reset after the headers → ZapierPresignedUnavailableSignal", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
        controller.error(new TypeError("terminated"));
      },
    });
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response(stream, { status: 200 }));

    await expect(
      fetchAndDecodeBundle(makeBlock(), scope, fetchImpl),
    ).rejects.toMatchObject({
      name: "ZapierPresignedUnavailableSignal",
      status: "network",
      message: expect.stringContaining("S3 body read failed: terminated"),
    });
  });

  it("body read timeout after the headers → ZapierPresignedUnavailableSignal", async () => {
    // AbortSignal.timeout does not run on vitest fake timers, so the stub
    // rejects the body read with the error Node raises when it fires.
    const response = new Response(new Uint8Array([1]), { status: 200 });
    vi.spyOn(response, "arrayBuffer").mockRejectedValue(
      new DOMException(
        "The operation was aborted due to timeout",
        "TimeoutError",
      ),
    );
    const fetchImpl = vi.fn().mockResolvedValue(response);

    await expect(
      fetchAndDecodeBundle(makeBlock(), scope, fetchImpl),
    ).rejects.toMatchObject({
      name: "ZapierPresignedUnavailableSignal",
      status: "network",
    });
  });

  it("SHA-256 mismatch → ResultCorruptError(checksum_mismatch) and fzstd never invoked", async () => {
    // Tamper the fixture bytes — if SHA check didn't run before fzstd,
    // fzstd would throw `decompress_error` (different kind). Seeing
    // `checksum_mismatch` proves the SHA gate fires first.
    const { compressed, checksum } = fixtureBundle();
    const tampered = new Uint8Array(compressed);
    tampered[0] ^= 0xff;
    const block = makeBlock({ compressed_checksum: checksum });
    const fetchImpl = vi.fn().mockResolvedValue(okResponse(tampered));

    await expect(
      fetchAndDecodeBundle(block, scope, fetchImpl),
    ).rejects.toMatchObject({
      name: "ResultCorruptError",
      kind: "checksum_mismatch",
    });
  });

  it("decompression failure → ResultCorruptError(decompress_error)", async () => {
    // Bytes whose SHA matches but aren't valid zstd.
    const garbage = Buffer.from([0, 1, 2, 3, 4, 5, 6, 7]);
    const checksum = `sha256:${crypto
      .createHash("sha256")
      .update(garbage)
      .digest("base64")}`;
    const block = makeBlock({ compressed_checksum: checksum });
    const fetchImpl = vi.fn().mockResolvedValue(okResponse(garbage));

    await expect(
      fetchAndDecodeBundle(block, scope, fetchImpl),
    ).rejects.toMatchObject({
      name: "ResultCorruptError",
      kind: "decompress_error",
    });
  });

  it("bundle that decodes to a non-object → ResultCorruptError(decompress_error)", async () => {
    // Precomputed fixture: zstd-compressed `[1,2,3]` (array root → invalid).
    const compressed = Uint8Array.from(
      Buffer.from("KLUv/SAHOQAAWzEsMiwzXQ==", "base64"),
    );
    const checksum = `sha256:${crypto
      .createHash("sha256")
      .update(compressed)
      .digest("base64")}`;
    const block = makeBlock({ compressed_checksum: checksum });
    const fetchImpl = vi.fn().mockResolvedValue(okResponse(compressed));

    await expect(
      fetchAndDecodeBundle(block, scope, fetchImpl),
    ).rejects.toMatchObject({
      name: "ResultCorruptError",
      kind: "decompress_error",
    });
  });

  it.each<[string, unknown]>([
    ["NaN", Number.NaN],
    ["negative", -1],
    ["non-integer", 1.5],
    ["above 10 MB ceiling", 10 * 1024 * 1024 + 1],
    ["MAX_SAFE_INTEGER", Number.MAX_SAFE_INTEGER],
  ])(
    "rejects malicious uncompressed_size (%s) before decompression",
    async (_label, badSize) => {
      // Cap derivation must not trust the wire value blindly. Until
      // envelope_sig is verified, a TLS-MITM or buggy upstream could
      // supply a size that effectively disables the cap. The bundle
      // fetcher should refuse before invoking the decompressor.
      const { compressed, checksum } = fixtureBundle();
      const block = makeBlock({
        compressed_checksum: checksum,
        uncompressed_size: badSize as number,
      });
      const fetchImpl = vi.fn().mockResolvedValue(okResponse(compressed));

      await expect(
        fetchAndDecodeBundle(block, scope, fetchImpl),
      ).rejects.toMatchObject({
        name: "ResultCorruptError",
        kind: "decompress_error",
      });
    },
  );
});
