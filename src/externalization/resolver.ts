/**
 * Lazy resolver for externalized operation bundles, scoped to one tick.
 *
 * The cache (`Map<operation_id, Promise<bag>>`) collapses multiple field
 * reads on the same operation into one fetch, and skips operations whose
 * results are never read on this tick.
 *
 * Resolution per operation:
 *   - If `presigned` is present, try the direct S3 GET.
 *   - On `ZapierPresignedUnavailableSignal` (403, expired, network) or
 *     `ResultCorruptError(checksum_mismatch)`, fall back to
 *     `fetchDeferred` — these are the only failures the server might
 *     succeed where the SDK didn't.
 *   - Other `ResultCorruptError` kinds and `ResultNotFoundError`
 *     propagate terminally; re-fetching server-side would just surface
 *     the same failure.
 *   - If `presigned` is absent, go straight to `fetchDeferred`.
 *
 * Rejected fetches are evicted from the cache so a later call (e.g. in
 * a subsequent tick with a refreshed lease) can retry.
 */
import type {
  Operation,
  PresignedBlock,
  DeferredFieldsResponse,
} from "../types";
import {
  ZapierPresignedUnavailableSignal,
  type FetchedBundleFields,
} from "./bundle";
import { ResultCorruptError } from "../errors";

export interface ResolverDeps {
  presignedFetcher: (
    block: PresignedBlock,
    scope: { executionId: string; operationId: string },
  ) => Promise<FetchedBundleFields>;
  deferredFetcher: (
    executionId: string,
    operationId: string,
    leaseToken: string,
  ) => Promise<DeferredFieldsResponse>;
}

export class OperationBundleResolver {
  private readonly cache = new Map<string, Promise<FetchedBundleFields>>();

  constructor(
    private readonly executionId: string,
    private readonly leaseToken: string,
    private readonly deps: ResolverDeps,
  ) {}

  /**
   * Resolve the field bag for `operation`. Subsequent calls with the same
   * `operation.id` share the in-flight promise (or its resolved value).
   * A rejected fetch is evicted so a later call can retry.
   */
  resolve(operation: Operation): Promise<FetchedBundleFields> {
    const cached = this.cache.get(operation.id);
    if (cached) return cached;

    const pending = this.fetchBag(operation).catch((err) => {
      this.cache.delete(operation.id);
      throw err;
    });
    this.cache.set(operation.id, pending);
    return pending;
  }

  private async fetchBag(op: Operation): Promise<FetchedBundleFields> {
    if (op.presigned) {
      try {
        return await this.deps.presignedFetcher(op.presigned, {
          executionId: this.executionId,
          operationId: op.id,
        });
      } catch (err) {
        if (!shouldFallback(err)) throw err;
        // fall through to deferredFetcher
      }
    }

    const fallback = await this.deps.deferredFetcher(
      this.executionId,
      op.id,
      this.leaseToken,
    );
    return fallback.fields;
  }
}

function shouldFallback(err: unknown): boolean {
  // Safe to use `instanceof` here (unlike SDK-2195's cross-bundle case): these
  // errors are constructed and caught within this bundle during operation
  // resolution, so a single class identity exists at the throw/catch site.
  if (err instanceof ZapierPresignedUnavailableSignal) return true;
  if (err instanceof ResultCorruptError && err.kind === "checksum_mismatch") {
    return true;
  }
  return false;
}
