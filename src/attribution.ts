import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { validate as isUuid, v5 as uuidv5 } from "uuid";

export interface CallerContextApi {
  runWithCallerContext<T>(
    context: { headers?: HeadersInit | null },
    run: () => T,
  ): T;
  getCallerContext(): { headers?: HeadersInit };
}

// Shared contract with sdkdurableapi's operations/operationId.ts: the execution
// UUID is the namespace and the operation name is the exact UUIDv5 input. New
// steps predict this ID before persistence; both sides must change together.
// Stored IDs remain authoritative. Fixed test vectors don't detect server drift.
export function deriveOperationId(
  executionId: string,
  operationName: string,
): string {
  // Older filesystem executions have malformed UUIDs. Hash those IDs into a
  // stable namespace so prediction and persistence agree without rewriting data.
  const namespace = isUuid(executionId)
    ? executionId
    : uuidv5(executionId, uuidv5.URL);
  return uuidv5(operationName, namespace);
}

let sdkContext: Promise<CallerContextApi | undefined> | undefined;

export function loadOptionalSdkContext(): Promise<
  CallerContextApi | undefined
> {
  return (sdkContext ??= loadSdkContext());
}

async function loadSdkContext(): Promise<CallerContextApi | undefined> {
  // tsup preserves __filename in CJS and import.meta.url in ESM.
  const require = createRequire(
    typeof __filename === "string" ? __filename : import.meta.url,
  );
  const name = "@zapier/zapier-sdk";
  let entry: string;
  try {
    // Native ESM resolution honors import exports; early Node 20 needs the
    // require fallback because import.meta.resolve is not available unflagged.
    entry =
      typeof __filename !== "string" &&
      typeof import.meta.resolve === "function"
        ? import.meta.resolve(name)
        : pathToFileURL(require.resolve(name)).href;
  } catch (error) {
    // A package with a missing entrypoint is installed but broken, not absent.
    const installed = require.resolve
      .paths(name)
      ?.some((path) => existsSync(join(path, name)));
    const { code } = error as NodeJS.ErrnoException;
    if (
      (code === "MODULE_NOT_FOUND" || code === "ERR_MODULE_NOT_FOUND") &&
      !installed
    )
      return undefined;
    throw error;
  }
  // Import failures (missing transitive dependencies or initialization errors)
  // deliberately propagate. Only top-level absence is optional.
  const sdk = await import(entry);
  return sdk.CALLER_CONTEXT_HEADERS_SUPPORTED === true &&
    typeof sdk.runWithCallerContext === "function" &&
    typeof sdk.getCallerContext === "function"
    ? sdk
    : undefined;
}
