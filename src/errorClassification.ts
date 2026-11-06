import type { HeldReason } from "./types";

export interface ErrorClassification {
  /** Server cause vocabulary; "unknown" when no rule matched. */
  cause: string;
  /** HTTP status when the error carries one. */
  statusCode?: number;
  /** What the held run points at (a connection id, app key, or action key,
   * per cause); becomes the hold's detail. */
  detail?: string;
}

const CAUSE_BY_ERROR_CODE = new Map<string, string>([
  ["authentication_error", "stale_authentication"],
  ["authentication_access_error", "authentication_revoked"],
  ["insufficient_tasks", "over_task_limit"],
  ["restricted_app", "access_restricted_app"],
  ["banned_app_action", "banned_app_action"],
  ["REFRESH_AUTH_FAILED", "stale_authentication"], // Relay
  ["AUTH_TEMPLATE_NOT_FOUND", "authentication_revoked"], // Relay
  ["ACCOUNT_TASKS_EXHAUSTED", "over_task_limit"], // Relay
]);
// Hold policy, separate from classification. A cause appears here only when
// the failure is fixable by user action, so the server should park the run
// rather than let it burn retries; a cause absent from this map reports on the
// checkpoint without ever holding.
const HELD_REASON_BY_CAUSE = new Map<string, HeldReason>([
  ["stale_authentication", "stale_authentication"],
  ["authentication_revoked", "authentication_revoked"],
  ["over_task_limit", "over_task_limit"],
  ["access_restricted_app", "app_restriction"],
  ["banned_app_action", "banned_app_action"],
]);

/** Returns the held reason for a classified cause, iff it is hold-eligible. */
export function heldReasonFor(cause: string): HeldReason | undefined {
  return HELD_REASON_BY_CAUSE.get(cause);
}

function readStatusCode(error: object): number | undefined {
  const statusCode = (error as { statusCode?: unknown }).statusCode;
  return typeof statusCode === "number" ? statusCode : undefined;
}

function readErrorCodes(error: object): string[] {
  const errors = (error as { errors?: unknown }).errors;
  if (!Array.isArray(errors)) return [];
  return errors
    .map((entry) => (entry as { code?: unknown } | null)?.code)
    .filter((code): code is string => typeof code === "string");
}

// Which error field the held run should point at, per cause: the connection
// to fix for auth failures, the app or action for restrictions. A cause
// without an entry (over_task_limit — an account quota, no target object)
// holds with no detail. The SDK stamps these fields on the error at the
// throw site, so wrapped causes carry them too.
const DETAIL_FIELD_BY_CAUSE = new Map<string, string>([
  ["stale_authentication", "connectionId"],
  ["authentication_revoked", "connectionId"],
  ["access_restricted_app", "appKey"],
  ["banned_app_action", "actionKey"],
]);

// `field` comes from DETAIL_FIELD_BY_CAUSE (never from the error), so a plain
// property read is safe from prototype keys.
function readDetail(error: object, field: string): string | undefined {
  const value = (error as Record<string, unknown>)[field];
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  return undefined;
}

function detailFor({
  cause,
  error,
}: {
  cause: string;
  error: object;
}): string | undefined {
  const field = DETAIL_FIELD_BY_CAUSE.get(cause);
  return field === undefined ? undefined : readDetail(error, field);
}

export function classifyError({
  error,
}: {
  error: unknown;
}): ErrorClassification {
  if (typeof error !== "object" || error === null) return { cause: "unknown" };

  // Step bodies idiomatically wrap failures (new Error("...", { cause })), so
  // walk the cause chain. Bounded — a cyclic cause must not hang the tick.
  let current: unknown = error;
  for (
    let depth = 0;
    depth < 5 && typeof current === "object" && current !== null;
    depth++
  ) {
    const statusCode = readStatusCode(current);
    for (const code of readErrorCodes(current)) {
      const cause = CAUSE_BY_ERROR_CODE.get(code);
      if (cause) {
        return {
          cause,
          statusCode,
          detail: detailFor({ cause, error: current }),
        };
      }
    }
    current = (current as { cause?: unknown }).cause;
  }
  return { cause: "unknown", statusCode: readStatusCode(error) };
}
