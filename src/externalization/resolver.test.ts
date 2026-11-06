import { describe, it, expect, vi } from "vitest";
import { OperationBundleResolver, type ResolverDeps } from "./resolver";
import { ZapierPresignedUnavailableSignal } from "./bundle";
import { ResultCorruptError, ResultNotFoundError } from "../errors";
import type { Operation, PresignedBlock } from "../types";

const SENTINEL = "zd-ext:v1:fake.payload";

function makeOp(overrides: Partial<Operation>): Operation {
  return {
    id: "op-default",
    execution_id: "exec-1",
    name: "step-1",
    type: "step",
    status: "completed",
    retry_count: 0,
    created_at: new Date().toISOString(),
    ...overrides,
  };
}

const presignedBlock: PresignedBlock = {
  url: "https://s3.example.com/x.zst",
  expires_at: new Date(Date.now() + 60_000).toISOString(),
  compressed_checksum: "sha256:deadbeef",
  compressed_size: 1,
  uncompressed_size: 1,
  compression: "zstd",
  compression_level: 3,
  zstd_version: "1.5.6",
  envelope_sig: "ignored",
};

function makeResolver(deps: Partial<ResolverDeps>): OperationBundleResolver {
  return new OperationBundleResolver("exec-1", "lease-1", {
    presignedFetcher: vi.fn(),
    deferredFetcher: vi.fn(),
    ...deps,
  });
}

describe("OperationBundleResolver", () => {
  it("uses presigned path when block is present", async () => {
    const presignedFetcher = vi.fn().mockResolvedValue({ result: { v: 1 } });
    const deferredFetcher = vi.fn();
    const resolver = makeResolver({ presignedFetcher, deferredFetcher });

    const bag = await resolver.resolve(
      makeOp({ id: "op-a", result: SENTINEL, presigned: presignedBlock }),
    );

    expect(bag).toEqual({ result: { v: 1 } });
    expect(presignedFetcher).toHaveBeenCalledExactlyOnceWith(presignedBlock, {
      executionId: "exec-1",
      operationId: "op-a",
    });
    expect(deferredFetcher).not.toHaveBeenCalled();
  });

  it("falls back to fetchDeferred when no presigned block", async () => {
    const presignedFetcher = vi.fn();
    const deferredFetcher = vi
      .fn()
      .mockResolvedValue({ fields: { result: "via-fallback" } });
    const resolver = makeResolver({ presignedFetcher, deferredFetcher });

    const bag = await resolver.resolve(
      makeOp({ id: "op-a", result: SENTINEL }),
    );

    expect(bag).toEqual({ result: "via-fallback" });
    expect(presignedFetcher).not.toHaveBeenCalled();
    expect(deferredFetcher).toHaveBeenCalledExactlyOnceWith(
      "exec-1",
      "op-a",
      "lease-1",
    );
  });

  it("falls back on 403 from presigned path", async () => {
    const presignedFetcher = vi
      .fn()
      .mockRejectedValue(new ZapierPresignedUnavailableSignal(403, "S3 403"));
    const deferredFetcher = vi
      .fn()
      .mockResolvedValue({ fields: { result: "ok" } });
    const resolver = makeResolver({ presignedFetcher, deferredFetcher });

    const bag = await resolver.resolve(
      makeOp({ id: "op-a", result: SENTINEL, presigned: presignedBlock }),
    );

    expect(bag).toEqual({ result: "ok" });
    expect(presignedFetcher).toHaveBeenCalledOnce();
    expect(deferredFetcher).toHaveBeenCalledOnce();
  });

  it("falls back on SHA-256 mismatch", async () => {
    const presignedFetcher = vi.fn().mockRejectedValue(
      new ResultCorruptError("sha mismatch", {
        kind: "checksum_mismatch",
        executionId: "exec-1",
        operationId: "op-a",
      }),
    );
    const deferredFetcher = vi
      .fn()
      .mockResolvedValue({ fields: { result: "recovered" } });
    const resolver = makeResolver({ presignedFetcher, deferredFetcher });

    const bag = await resolver.resolve(
      makeOp({ id: "op-a", result: SENTINEL, presigned: presignedBlock }),
    );

    expect(bag).toEqual({ result: "recovered" });
  });

  it("does NOT fall back on decompress_error (terminal)", async () => {
    const presignedFetcher = vi.fn().mockRejectedValue(
      new ResultCorruptError("bad zstd", {
        kind: "decompress_error",
        executionId: "exec-1",
        operationId: "op-a",
      }),
    );
    const deferredFetcher = vi.fn();
    const resolver = makeResolver({ presignedFetcher, deferredFetcher });

    await expect(
      resolver.resolve(
        makeOp({ id: "op-a", result: SENTINEL, presigned: presignedBlock }),
      ),
    ).rejects.toMatchObject({
      name: "ResultCorruptError",
      kind: "decompress_error",
    });
    expect(deferredFetcher).not.toHaveBeenCalled();
  });

  it("does NOT fall back on ResultNotFoundError (terminal)", async () => {
    const presignedFetcher = vi.fn().mockRejectedValue(
      new ResultNotFoundError("missing", {
        executionId: "exec-1",
        operationId: "op-a",
      }),
    );
    const deferredFetcher = vi.fn();
    const resolver = makeResolver({ presignedFetcher, deferredFetcher });

    await expect(
      resolver.resolve(
        makeOp({ id: "op-a", result: SENTINEL, presigned: presignedBlock }),
      ),
    ).rejects.toBeInstanceOf(ResultNotFoundError);
    expect(deferredFetcher).not.toHaveBeenCalled();
  });

  it("caches successful resolution per operation_id", async () => {
    const presignedFetcher = vi.fn().mockResolvedValue({ result: "value" });
    const resolver = makeResolver({ presignedFetcher });
    const op = makeOp({
      id: "op-cached",
      result: SENTINEL,
      presigned: presignedBlock,
    });

    const a = await resolver.resolve(op);
    const b = await resolver.resolve(op);

    expect(a).toBe(b); // same resolved bag reference
    expect(presignedFetcher).toHaveBeenCalledOnce();
  });

  it("coalesces concurrent calls to one in-flight fetch", async () => {
    let resolveFetch: (value: { result: string }) => void = () => {};
    const presignedFetcher = vi.fn(
      () =>
        new Promise<{ result: string }>((r) => {
          resolveFetch = r;
        }),
    );
    const resolver = makeResolver({ presignedFetcher });
    const op = makeOp({
      id: "op-coalesce",
      result: SENTINEL,
      presigned: presignedBlock,
    });

    const a = resolver.resolve(op);
    const b = resolver.resolve(op);
    resolveFetch({ result: "ok" });

    expect(await a).toEqual({ result: "ok" });
    expect(await b).toEqual({ result: "ok" });
    expect(presignedFetcher).toHaveBeenCalledOnce();
  });

  it("returns the bag as-is — missing-field detection is the caller's job", async () => {
    // The resolver doesn't know which fields the operation expected. The
    // read site (DurableContext.readStepResult) handles missing-field
    // detection; this test pins that the resolver itself doesn't reject
    // a bag that's structurally fine but happens to lack a field.
    const presignedFetcher = vi.fn().mockResolvedValue({ other: "field" });
    const resolver = makeResolver({ presignedFetcher });
    const bag = await resolver.resolve(
      makeOp({ id: "op-a", result: SENTINEL, presigned: presignedBlock }),
    );
    expect(bag).toEqual({ other: "field" });
  });

  it("evicts rejected fetches so a later call can retry", async () => {
    const presignedFetcher = vi
      .fn()
      .mockRejectedValueOnce(
        new ZapierPresignedUnavailableSignal("network", "x"),
      )
      .mockResolvedValueOnce({ result: "second-try" });
    const deferredFetcher = vi
      .fn()
      // First call: network failure on presigned, fallback also fails.
      .mockRejectedValueOnce(new Error("transient"))
      // Second call: presigned succeeds (mockResolvedValueOnce above).
      .mockResolvedValue({ fields: { result: "unused" } });
    const resolver = makeResolver({ presignedFetcher, deferredFetcher });
    const op = makeOp({
      id: "op-retry",
      result: SENTINEL,
      presigned: presignedBlock,
    });

    await expect(resolver.resolve(op)).rejects.toThrow("transient");
    const bag = await resolver.resolve(op);
    expect(bag).toEqual({ result: "second-try" });
  });
});
