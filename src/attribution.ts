import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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
  // An SDK that is already loaded has registered itself. Bundles rely on this;
  // the lookup below is for older SDKs and for one not imported yet.
  const registered = usable(
    (globalThis as Record<symbol, unknown>)[
      Symbol.for("@zapier/zapier-sdk/caller-context-api")
    ],
  );
  if (registered) return Promise.resolve(registered);
  return (sdkContext ??= loadSdkContext());
}

async function loadSdkContext(): Promise<CallerContextApi | undefined> {
  // tsup preserves __filename in CJS and import.meta.url in ESM.
  const location =
    typeof __filename === "string" ? __filename : import.meta.url;
  // A bundle built for an isolate (workerd) has neither, so there is nowhere to
  // resolve the SDK from. Run without attribution, as when the SDK is absent.
  if (!location) return undefined;
  const require = createRequire(location);
  const name = "@zapier/zapier-sdk";
  // A package on disk with a missing entrypoint is installed but broken, not
  // absent. A bundle has no node_modules to find it in, and workerd's require
  // has no resolve to look with.
  const installed = () =>
    require.resolve?.paths(name)?.some((path) => existsSync(join(path, name)));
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
    const { code } = error as NodeJS.ErrnoException;
    if (
      (code === "MODULE_NOT_FOUND" || code === "ERR_MODULE_NOT_FOUND") &&
      !installed()
    )
      return undefined;
    throw error;
  }
  // Import failures (missing transitive dependencies or initialization errors)
  // deliberately propagate. Only top-level absence is optional, which in a
  // bundle shows up here: workerd resolves a name to a path that holds nothing.
  let sdk;
  try {
    sdk = await import(entry);
  } catch (error) {
    // Native ESM resolves an export without checking that its file exists, so
    // an installed SDK can get this far with nothing to load.
    if (
      entry.startsWith("file:") &&
      !existsSync(fileURLToPath(entry)) &&
      !installed()
    )
      return undefined;
    throw error;
  }
  return usable(sdk);
}

/** The SDK's caller-context functions, if `candidate` offers all of them. */
function usable(candidate: unknown): CallerContextApi | undefined {
  const api = candidate as
    | (Partial<CallerContextApi> & { CALLER_CONTEXT_HEADERS_SUPPORTED?: true })
    | undefined;
  return api?.CALLER_CONTEXT_HEADERS_SUPPORTED === true &&
    typeof api.runWithCallerContext === "function" &&
    typeof api.getCallerContext === "function"
    ? (api as CallerContextApi)
    : undefined;
}
