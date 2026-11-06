const nodeZstdDecompress =
  typeof process === "undefined"
    ? undefined
    : process.getBuiltinModule?.("node:zlib")?.zstdDecompress;

type ZstdCapableDecompressionStreamCtor = new (
  format: "zstd",
) => GenericTransformStream;

/**
 * `DecompressionStream` itself isn't universal — Cloudflare Workers,
 * Deno without `--unstable-byonm`, React Native, and older Node lack
 * the global entirely. Dereferencing it at module scope (outside a
 * guard) would throw `ReferenceError` on import, breaking the whole
 * `zapier-durable` package, not just the native path. Check via
 * `typeof` before the constructor probe.
 */
const hasNativeZstd: boolean = (() => {
  if (typeof DecompressionStream === "undefined") return false;
  try {
    new (DecompressionStream as unknown as ZstdCapableDecompressionStreamCtor)(
      "zstd",
    );
    return true;
  } catch {
    return false;
  }
})();

export interface DecompressOptions {
  /**
   * Hard cap on the decompressed output. The caller is expected to
   * derive this from the server-signed `uncompressed_size` (plus a
   * small slack for length-encoding variance), so a malicious or
   * buggy upstream cannot blow past the server's own write cap.
   */
  maxUncompressedBytes: number;
}

function capExceededError(maxUncompressedBytes: number): Error {
  return new Error(
    `Decompressed output exceeded cap of ${maxUncompressedBytes} bytes`,
  );
}

export async function decompressZstd(
  compressed: Uint8Array,
  opts: DecompressOptions,
): Promise<Uint8Array> {
  if (nodeZstdDecompress) {
    return new Promise((resolve, reject) => {
      nodeZstdDecompress(
        compressed,
        { maxOutputLength: opts.maxUncompressedBytes },
        (error, result) => {
          if (!error) resolve(result);
          else if (
            (error as { code?: unknown }).code === "ERR_BUFFER_TOO_LARGE"
          ) {
            // Match the Web Streams and fzstd paths so callers see one
            // consistent failure regardless of which decoder ran.
            reject(capExceededError(opts.maxUncompressedBytes));
          } else reject(error);
        },
      );
    });
  }
  if (hasNativeZstd) {
    return decompressNative(compressed, opts.maxUncompressedBytes);
  }
  return decompressFallback(compressed, opts.maxUncompressedBytes);
}

async function decompressNative(
  compressed: Uint8Array,
  maxUncompressedBytes: number,
): Promise<Uint8Array> {
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(compressed);
      controller.close();
    },
  });

  const reader = source
    .pipeThrough(
      new (DecompressionStream as unknown as ZstdCapableDecompressionStreamCtor)(
        "zstd",
      ) as TransformStream<Uint8Array, Uint8Array>,
    )
    .getReader();

  const chunks: Uint8Array[] = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxUncompressedBytes) {
      // Cancel propagates upstream and tears down the decompressor
      // mid-flight, so we don't keep decoding bytes we'll never use.
      await reader.cancel();
      throw capExceededError(maxUncompressedBytes);
    }
    chunks.push(value);
  }

  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function decompressFallback(
  compressed: Uint8Array,
  maxUncompressedBytes: number,
): Promise<Uint8Array> {
  const { decompress } = await import("fzstd");
  const out = decompress(compressed);
  if (out.length > maxUncompressedBytes) {
    throw capExceededError(maxUncompressedBytes);
  }
  return out;
}
