/**
 * Error cause capture for durable steps.
 *
 * A step that exhausts its retries throws a StepExhaustedError whose `cause`
 * is the underlying failure. That cause must serve two readers with opposite
 * needs:
 *
 *   - Observability: when the StepExhaustedError is left uncaught, the host
 *     (in-sandbox harness, CLI, test runner) must be able to report the
 *     underlying error in full — name, message, stack, own properties, and any
 *     nested cause.
 *   - Stable contract: when workflow code catches the error, it sees only the
 *     blessed fields. Both the live exhaustion and every replay rehydrate the
 *     cause from the same journaled bytes, so any field already reads the same
 *     across replays; bounding the visible set instead lets the rest of the
 *     captured cause's shape evolve later without changing how an
 *     already-journaled workflow behaves on replay.
 *
 * We reconcile the two by (1) journaling the full serialized error so both
 * ticks rehydrate an identical cause, and (2) wrapping the cause in a Proxy
 * that hides non-blessed fields while the determinism guard reports GUARDED
 * mode. Outside GUARDED mode — inside a step, or once the error has propagated
 * out of the workflow — the full cause is visible.
 */
import type { DeterminismGuard } from "./guard";

/**
 * Fields a caught cause exposes to workflow code while the determinism guard
 * reports GUARDED mode. The journal rehydrates an identical cause on the live
 * exhaustion and every replay, so determinism doesn't constrain this set; it's
 * a forward-compatibility bound. Restricting catch logic to a small stable set
 * lets the rest of the captured cause's shape evolve without changing how an
 * already-journaled workflow behaves on replay. `statusCode` is blessed so
 * catch logic can branch on a failed SDK call's HTTP status.
 */
export const BLESSED_CAUSE_FIELDS: ReadonlySet<string> = new Set([
  "name",
  "message",
  "statusCode",
]);

/** Cap the cause chain we walk so a self-referential chain can't loop forever. */
const MAX_CAUSE_DEPTH = 8;

interface SerializedError {
  name?: unknown;
  message?: unknown;
  stack?: unknown;
  cause?: unknown;
  [key: string]: unknown;
}

/**
 * Convert a thrown value into a JSON-safe representation. Errors become a plain
 * object carrying name/message/stack, their own enumerable properties, and a
 * recursively serialized `cause`. Non-error values pass through unchanged (a
 * thrown string stays a string). Circular references collapse to "[Circular]".
 */
export function serializeError(
  value: unknown,
  seen: WeakSet<object> = new WeakSet(),
  depth = 0,
): unknown {
  if (value === null) {
    return null;
  }
  if (typeof value !== "object") {
    // Coerce to a JSON-round-trip-stable value. The journal stores the
    // JSON-encoded bytes while the live cause is rehydrated from this object,
    // so anything JSON would change (BigInt, NaN/Infinity, functions, symbols)
    // must be normalized here or the two would diverge across replays — and a
    // BigInt would make the checkpoint's JSON encoding throw outright.
    if (typeof value === "string" || typeof value === "boolean") {
      return value;
    }
    if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        return null;
      }
      // Normalize -0, which JSON encodes (and parses back) as 0.
      return value === 0 ? 0 : value;
    }
    if (typeof value === "bigint") {
      return value.toString();
    }
    // function, symbol, or undefined — JSON cannot represent these.
    return null;
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);

  if (value instanceof Error) {
    // name/message are non-enumerable (the loop below won't see them) and are
    // typed as strings but can be mutated to anything at runtime, so coerce
    // them through serializeError like every other field to keep the output
    // JSON-safe.
    const out: SerializedError = {
      name: serializeError(value.name, seen, depth + 1),
      message: serializeError(value.message, seen, depth + 1),
    };
    if (typeof value.stack === "string") {
      out.stack = value.stack;
    }
    for (const key of Object.keys(value)) {
      if (
        key === "name" ||
        key === "message" ||
        key === "stack" ||
        key === "cause"
      ) {
        continue;
      }
      out[key] = serializeError(
        (value as unknown as Record<string, unknown>)[key],
        seen,
        depth + 1,
      );
    }
    const cause = (value as { cause?: unknown }).cause;
    if (cause !== undefined && depth < MAX_CAUSE_DEPTH) {
      out.cause = serializeError(cause, seen, depth + 1);
    }
    return out;
  }

  if (Array.isArray(value)) {
    // Array.from (not map) materializes sparse holes as undefined, which then
    // serialize to null — matching how JSON encodes holes — so the output
    // stays round-trip-stable.
    return Array.from(value, (item) => serializeError(item, seen, depth + 1));
  }

  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    out[key] = serializeError(
      (value as Record<string, unknown>)[key],
      seen,
      depth + 1,
    );
  }
  return out;
}

/**
 * Rebuild a thrown value from its serialized form. An object carrying a string
 * `name` or `message` becomes a real Error (so `cause instanceof Error` holds
 * consistently) with its stack, own properties, and nested cause restored;
 * anything else passes through. The function is pure, so applying it to the
 * journaled bytes on a replay tick yields a cause identical to the live tick's.
 */
export function deserializeError(value: unknown, depth = 0): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return value;
  }
  const obj = value as Record<string, unknown>;
  const looksLikeError =
    typeof obj.name === "string" || typeof obj.message === "string";
  if (!looksLikeError) {
    return value;
  }

  const err = new Error(typeof obj.message === "string" ? obj.message : "");
  if (typeof obj.name === "string") {
    err.name = obj.name;
  }
  if (typeof obj.stack === "string") {
    err.stack = obj.stack;
  }
  for (const key of Object.keys(obj)) {
    if (
      key === "name" ||
      key === "message" ||
      key === "stack" ||
      key === "cause"
    ) {
      continue;
    }
    (err as unknown as Record<string, unknown>)[key] = obj[key];
  }
  if (obj.cause !== undefined && depth < MAX_CAUSE_DEPTH) {
    (err as { cause?: unknown }).cause = deserializeError(obj.cause, depth + 1);
  }
  return err;
}

/**
 * Wrap a cause so that, while the determinism guard reports GUARDED mode, only
 * the blessed fields are readable; non-blessed data fields read as `undefined`
 * and don't enumerate. Methods and symbol-keyed members always pass through so
 * the value still logs and stringifies. Outside GUARDED mode the wrapper is
 * transparent, exposing the full cause to step code and to the host that
 * reports an uncaught error.
 *
 * A non-blessed field has a deterministic safe value here (`undefined`), so we
 * redact rather than throw — unlike the global guards, which throw because no
 * deterministic value exists for Date.now()/random/etc.
 */
export function guardErrorCause(
  cause: unknown,
  guard: DeterminismGuard,
): unknown {
  if (cause === null || typeof cause !== "object") {
    return cause;
  }

  const isHidden = (prop: string | symbol): boolean => {
    if (typeof prop === "symbol") {
      return false;
    }
    if (BLESSED_CAUSE_FIELDS.has(prop)) {
      return false;
    }
    return guard.mode === "GUARDED";
  };

  return new Proxy(cause as object, {
    get(target, prop) {
      // Read against the target, not the proxy: Error's lazy `stack` accessor
      // returns undefined when invoked with a proxy as its receiver.
      const value = Reflect.get(target, prop);
      // Methods (e.g. toString) stay callable so the value still stringifies.
      if (typeof value === "function") {
        return value;
      }
      if (isHidden(prop)) {
        // A non-configurable, non-writable own data property can't legally
        // report a different value from a get trap; surface the real value.
        const desc = Reflect.getOwnPropertyDescriptor(target, prop);
        if (desc && desc.configurable === false && desc.writable === false) {
          return value;
        }
        return undefined;
      }
      return value;
    },
    has(target, prop) {
      if (isHidden(prop)) {
        // A non-configurable own property can't be hidden from `in` either
        // (e.g. an array cause's `length`), so report it to avoid a TypeError.
        const desc = Reflect.getOwnPropertyDescriptor(target, prop);
        if (desc && desc.configurable === false) {
          return true;
        }
        return false;
      }
      return Reflect.has(target, prop);
    },
    ownKeys(target) {
      const keys = Reflect.ownKeys(target);
      if (guard.mode !== "GUARDED") {
        return keys;
      }
      // A non-configurable own key must be reported, so keep it regardless.
      return keys.filter((key) => {
        const desc = Reflect.getOwnPropertyDescriptor(target, key);
        if (desc && desc.configurable === false) {
          return true;
        }
        return !isHidden(key);
      });
    },
    getOwnPropertyDescriptor(target, prop) {
      const desc = Reflect.getOwnPropertyDescriptor(target, prop);
      if (desc && desc.configurable === false) {
        return desc;
      }
      if (isHidden(prop)) {
        return undefined;
      }
      return desc;
    },
  });
}
