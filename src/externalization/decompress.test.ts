import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

class IdentityDecompressionStream extends TransformStream<
  Uint8Array,
  Uint8Array
> {
  constructor(format: string) {
    if (format !== "zstd") throw new TypeError(`Unsupported: ${format}`);
    super({
      transform(chunk, controller) {
        controller.enqueue(chunk);
      },
    });
  }
}

class ChunkingDecompressionStream extends TransformStream<
  Uint8Array,
  Uint8Array
> {
  /** Splits a single input chunk into N equal output chunks so the cap-check loop runs over multiple iterations. */
  constructor(format: string) {
    if (format !== "zstd") throw new TypeError(`Unsupported: ${format}`);
    super({
      transform(chunk, controller) {
        const half = Math.ceil(chunk.byteLength / 2);
        controller.enqueue(chunk.subarray(0, half));
        controller.enqueue(chunk.subarray(half));
      },
    });
  }
}

class NoZstdDecompressionStream extends TransformStream<
  Uint8Array,
  Uint8Array
> {
  constructor(format: string) {
    if (format === "zstd") throw new TypeError("zstd not supported here");
    super();
  }
}

/** zstd-compressed `{"result":{"value":42,"nested":{"ok":true}}}`. Same fixture as bundle.test.ts. */
const FZSTD_FIXTURE =
  "KLUv/SAsYQEAeyJyZXN1bHQiOnsidmFsdWUiOjQyLCJuZXN0ZWQiOnsib2siOnRydWV9fX0=";
const FZSTD_FIXTURE_DECODED = '{"result":{"value":42,"nested":{"ok":true}}}';

function fzstdFixture(): Uint8Array {
  return Uint8Array.from(Buffer.from(FZSTD_FIXTURE, "base64"));
}

function stubNodeZstd() {
  const decoder =
    vi.fn<
      (
        input: Uint8Array,
        options: { maxOutputLength: number },
        callback: (error: Error | null, result: Uint8Array) => void,
      ) => void
    >();
  vi.spyOn(process, "getBuiltinModule").mockReturnValue({
    zstdDecompress: decoder,
  });
  return decoder;
}

describe("decompressZstd", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.doUnmock("fzstd");
  });

  it.each([false, true])(
    "prefers native Node zstd without importing fzstd (Web Streams available: %s)",
    async (webStreams) => {
      const expected = new TextEncoder().encode(FZSTD_FIXTURE_DECODED);
      const decoder = stubNodeZstd().mockImplementation(
        (_input, _options, callback) => {
          callback(null, expected);
        },
      );
      vi.stubGlobal(
        "DecompressionStream",
        webStreams ? IdentityDecompressionStream : undefined,
      );
      vi.doMock("fzstd", () => {
        throw new Error("fzstd must not be imported when Node supports zstd");
      });
      const { decompressZstd } = await import("./decompress");
      const padded = new Uint8Array(fzstdFixture().length + 8);
      padded.set(fzstdFixture(), 4);
      const input = padded.subarray(4, -4);

      const out = await decompressZstd(input, { maxUncompressedBytes: 1024 });

      expect(out).toBe(expected);
      expect(decoder).toHaveBeenCalledExactlyOnceWith(
        input,
        { maxOutputLength: 1024 },
        expect.any(Function),
      );
      expect(decoder.mock.calls[0][0]).toBe(input);
    },
  );

  it("enforces the output cap with the current runtime's real decoder", async () => {
    const { decompressZstd } = await import("./decompress");

    await expect(
      decompressZstd(fzstdFixture(), { maxUncompressedBytes: 8 }),
    ).rejects.toThrow("Decompressed output exceeded cap of 8 bytes");
  });

  it("maps native Node ERR_BUFFER_TOO_LARGE to the shared cap error", async () => {
    const tooLarge = Object.assign(new RangeError("Cannot create a Buffer"), {
      code: "ERR_BUFFER_TOO_LARGE",
    });
    stubNodeZstd().mockImplementation((_input, _options, callback) => {
      callback(tooLarge, new Uint8Array());
    });
    const { decompressZstd } = await import("./decompress");

    const rejection = decompressZstd(fzstdFixture(), {
      maxUncompressedBytes: 8,
    });
    await expect(rejection).rejects.toThrow(
      "Decompressed output exceeded cap of 8 bytes",
    );
    await expect(rejection).rejects.not.toBeInstanceOf(RangeError);
  });

  it("propagates native Node failures without retrying the JavaScript decoder", async () => {
    const failure = new Error("corrupt zstd");
    stubNodeZstd().mockImplementation((_input, _options, callback) => {
      callback(failure, new Uint8Array());
    });
    const fallback = vi.fn(() => new Uint8Array([42]));
    vi.doMock("fzstd", () => ({ decompress: fallback }));
    const { decompressZstd } = await import("./decompress");

    await expect(
      decompressZstd(new Uint8Array([0, 1, 2, 3]), {
        maxUncompressedBytes: 1024,
      }),
    ).rejects.toBe(failure);
    expect(fallback).not.toHaveBeenCalled();
  });

  it("rejects corrupt input with the current runtime's real decoder", async () => {
    const { decompressZstd } = await import("./decompress");
    await expect(
      decompressZstd(new Uint8Array([0, 1, 2, 3]), {
        maxUncompressedBytes: 1024,
      }),
    ).rejects.toBeInstanceOf(Error);
  });

  it("preserves Uint8Array offsets with the current runtime's real decoder", async () => {
    const fixture = fzstdFixture();
    const padded = new Uint8Array(fixture.length + 8);
    padded.set(fixture, 4);
    const { decompressZstd } = await import("./decompress");

    const out = await decompressZstd(padded.subarray(4, -4), {
      maxUncompressedBytes: 1024,
    });

    expect(new TextDecoder().decode(out)).toBe(FZSTD_FIXTURE_DECODED);
  });

  describe("Web Streams path", () => {
    beforeEach(() => {
      vi.spyOn(process, "getBuiltinModule").mockReturnValue({});
    });

    it("decodes real zstd through the runtime's Web Streams or JavaScript fallback", async () => {
      const { decompressZstd } = await import("./decompress");
      const out = await decompressZstd(fzstdFixture(), {
        maxUncompressedBytes: 1024,
      });
      expect(new TextDecoder().decode(out)).toBe(FZSTD_FIXTURE_DECODED);
      await expect(
        decompressZstd(fzstdFixture(), { maxUncompressedBytes: 8 }),
      ).rejects.toThrow("Decompressed output exceeded cap of 8 bytes");
      await expect(
        decompressZstd(new Uint8Array([0, 1, 2, 3]), {
          maxUncompressedBytes: 1024,
        }),
      ).rejects.toBeInstanceOf(Error);
    });

    it("uses DecompressionStream when available", async () => {
      vi.stubGlobal("DecompressionStream", IdentityDecompressionStream);
      const { decompressZstd } = await import("./decompress");

      const input = new TextEncoder().encode("hello world");
      const out = await decompressZstd(input, { maxUncompressedBytes: 1024 });

      expect(new TextDecoder().decode(out)).toBe("hello world");
    });

    it("concatenates multi-chunk output", async () => {
      vi.stubGlobal("DecompressionStream", ChunkingDecompressionStream);
      const { decompressZstd } = await import("./decompress");

      const input = new TextEncoder().encode("hello world");
      const out = await decompressZstd(input, { maxUncompressedBytes: 1024 });

      expect(new TextDecoder().decode(out)).toBe("hello world");
    });

    it("throws when running uncompressed size exceeds cap (early abort)", async () => {
      vi.stubGlobal("DecompressionStream", ChunkingDecompressionStream);
      const { decompressZstd } = await import("./decompress");

      const input = new TextEncoder().encode("hello world"); // 11 bytes
      await expect(
        decompressZstd(input, { maxUncompressedBytes: 4 }),
      ).rejects.toThrow(/exceeded cap of 4 bytes/);
    });

    it("does not fall back to fzstd when the native path is in use", async () => {
      // Make the dynamic fzstd import explode. If the native path is wired
      // correctly, it never runs and the test still passes.
      vi.stubGlobal("DecompressionStream", IdentityDecompressionStream);
      vi.doMock("fzstd", () => {
        throw new Error("fzstd must not be imported on the native path");
      });
      const { decompressZstd } = await import("./decompress");

      const input = new TextEncoder().encode("ok");
      await expect(
        decompressZstd(input, { maxUncompressedBytes: 1024 }),
      ).resolves.toEqual(input);
    });
  });

  describe("fallback path", () => {
    beforeEach(() => {
      vi.spyOn(process, "getBuiltinModule").mockReturnValue({});
    });

    it("supports Node versions without getBuiltinModule", async () => {
      vi.stubGlobal("process", { ...process, getBuiltinModule: undefined });
      vi.stubGlobal("DecompressionStream", undefined);
      const { decompressZstd } = await import("./decompress");

      const out = await decompressZstd(fzstdFixture(), {
        maxUncompressedBytes: 1024,
      });

      expect(new TextDecoder().decode(out)).toBe(FZSTD_FIXTURE_DECODED);
    });

    it("uses fzstd when DecompressionStream('zstd') is unavailable", async () => {
      vi.stubGlobal("DecompressionStream", NoZstdDecompressionStream);
      const { decompressZstd } = await import("./decompress");

      const out = await decompressZstd(fzstdFixture(), {
        maxUncompressedBytes: 1024,
      });

      expect(new TextDecoder().decode(out)).toBe(FZSTD_FIXTURE_DECODED);
    });

    it("throws when output exceeds cap (length check)", async () => {
      vi.stubGlobal("DecompressionStream", NoZstdDecompressionStream);
      const { decompressZstd } = await import("./decompress");

      // Fixture decompresses to 44 bytes; cap at 8 forces a rejection.
      await expect(
        decompressZstd(fzstdFixture(), { maxUncompressedBytes: 8 }),
      ).rejects.toThrow(/exceeded cap of 8 bytes/);
    });

    it("surfaces fzstd parse failures as a plain Error", async () => {
      vi.stubGlobal("DecompressionStream", NoZstdDecompressionStream);
      const { decompressZstd } = await import("./decompress");

      const garbage = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]);
      await expect(
        decompressZstd(garbage, { maxUncompressedBytes: 1024 }),
      ).rejects.toBeInstanceOf(Error);
    });

    it("imports cleanly and falls back to fzstd when DecompressionStream is undefined", async () => {
      // Locks in the typeof guard: runtimes like Cloudflare Workers, Deno
      // without --unstable-byonm, React Native, and older Node lack the
      // `DecompressionStream` global entirely. Dereferencing it at module
      // scope would throw `ReferenceError` on import — i.e., break the
      // whole zapier-durable package, not just the native path.
      vi.stubGlobal("DecompressionStream", undefined);
      const { decompressZstd } = await import("./decompress");

      const out = await decompressZstd(fzstdFixture(), {
        maxUncompressedBytes: 1024,
      });

      expect(new TextDecoder().decode(out)).toBe(FZSTD_FIXTURE_DECODED);
    });
  });
});
