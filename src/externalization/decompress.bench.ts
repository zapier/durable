import assert from "node:assert/strict";
import { zstdCompressSync } from "node:zlib";
import { bench, describe } from "vitest";
import { decompress } from "fzstd";
import { decompressZstd } from "./decompress";

for (const bytes of [44, 64 * 1024, 1024 * 1024, 8 * 1024 * 1024]) {
  const text = Buffer.alloc(bytes);
  let seed = 42;
  for (let index = 0; index < text.length; index++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    text[index] = 97 + ((seed >>> 24) % 26);
  }
  const expected = Buffer.from(JSON.stringify({ result: text.toString() }));
  const compressed = zstdCompressSync(expected);
  const options = { maxUncompressedBytes: expected.length };
  assert.deepEqual(
    Buffer.from(await decompressZstd(compressed, options)),
    expected,
  );
  assert.deepEqual(Buffer.from(decompress(compressed)), expected);

  describe(`warm zstd decode: ${expected.length} bytes (${compressed.length} compressed)`, () => {
    bench(
      "fzstd fallback",
      () => {
        const result = decompress(compressed);
        if (result.length > options.maxUncompressedBytes)
          throw new Error("Decompressed output exceeded cap");
        return Promise.resolve();
      },
      { time: 500, warmupTime: 100 },
    );
    bench(
      "SDK native Node",
      async () => {
        await decompressZstd(compressed, options);
      },
      { time: 500, warmupTime: 100 },
    );
  });
}
