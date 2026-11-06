import { describe, it, expect } from "vitest";
import { inspect } from "node:util";
import { DeterminismGuard } from "./guard";
import {
  serializeError,
  deserializeError,
  guardErrorCause,
} from "./errorCause";

describe("serializeError", () => {
  it("captures name, message, and stack of an Error", () => {
    const out = serializeError(new TypeError("boom")) as Record<
      string,
      unknown
    >;
    expect(out.name).toBe("TypeError");
    expect(out.message).toBe("boom");
    expect(typeof out.stack).toBe("string");
  });

  it("captures own enumerable properties", () => {
    const err = new Error("rate limited") as Error & { statusCode?: number };
    err.statusCode = 429;
    const out = serializeError(err) as Record<string, unknown>;
    expect(out.statusCode).toBe(429);
  });

  it("recursively serializes a nested cause", () => {
    const wrapper = new Error("wrapper", { cause: new Error("root") });
    const out = serializeError(wrapper) as Record<string, unknown>;
    expect((out.cause as Record<string, unknown>).message).toBe("root");
  });

  it("passes non-error values through", () => {
    expect(serializeError("boom")).toBe("boom");
    expect(serializeError(42)).toBe(42);
    expect(serializeError(null)).toBe(null);
    expect(serializeError({ code: 1 })).toEqual({ code: 1 });
  });

  it("collapses circular references", () => {
    const err = new Error("loop") as Error & { self?: unknown };
    err.self = err;
    const out = serializeError(err) as Record<string, unknown>;
    expect(out.self).toBe("[Circular]");
  });
});

describe("serializeError JSON stability", () => {
  function errorWithExoticProps(): Error & Record<string, unknown> {
    const err = new Error("boom") as Error & Record<string, unknown>;
    err.big = 42n;
    err.nan = NaN;
    err.inf = Infinity;
    err.fn = () => 1;
    err.undef = undefined;
    err.nested = { big: 10n, list: [1n, NaN, () => 2] };
    return err;
  }

  it("produces output that survives a JSON round-trip unchanged", () => {
    // This is the determinism guarantee: the live cause is rehydrated from
    // serializeError's output while replay rehydrates from the JSON-encoded
    // journal, so the output must equal its own JSON round-trip.
    const out = serializeError(errorWithExoticProps());
    expect(JSON.parse(JSON.stringify(out))).toEqual(out);
  });

  it("coerces non-JSON values to stable representations", () => {
    const out = serializeError(errorWithExoticProps()) as Record<
      string,
      unknown
    >;
    expect(out.big).toBe("42");
    expect(out.nan).toBe(null);
    expect(out.inf).toBe(null);
    expect(out.fn).toBe(null);
    expect(out.undef).toBe(null);
  });

  it("coerces non-JSON array elements to stable values", () => {
    const err = new Error("boom") as Error & { list?: unknown[] };
    err.list = [1, NaN, () => 0, 3n];
    const out = serializeError(err) as { list: unknown[] };
    expect(out.list).toEqual([1, null, null, "3"]);
  });

  it("does not throw when JSON-encoding an error carrying a BigInt", () => {
    const err = new Error("boom") as Error & { amount?: bigint };
    err.amount = 9007199254740993n;
    expect(() => JSON.stringify(serializeError(err))).not.toThrow();
  });

  it("normalizes -0 so it survives a JSON round-trip", () => {
    const err = new Error("boom") as Error & { zero?: number };
    err.zero = -0;
    const out = serializeError(err) as { zero: number };
    expect(Object.is(out.zero, -0)).toBe(false);
    expect(out.zero).toBe(0);
    expect(JSON.parse(JSON.stringify(out))).toEqual(out);
  });

  it("materializes sparse array holes as null", () => {
    const list: unknown[] = [];
    list[0] = 1;
    list[2] = 3; // index 1 is a hole
    const err = new Error("boom") as Error & { list?: unknown[] };
    err.list = list;
    const out = serializeError(err) as { list: unknown[] };
    expect(out.list).toEqual([1, null, 3]);
    expect(JSON.parse(JSON.stringify(out))).toEqual(out);
  });

  it("carries the cause's stack into the stringified full error", () => {
    const underlying = new Error("db timeout");
    const wrapper = new Error("step failed", { cause: underlying });

    const serialized = serializeError(wrapper) as { cause: { stack?: string } };
    expect(serialized.cause.stack).toBe(underlying.stack);

    // The host reports the stringified form; the cause's full stack must
    // survive the round-trip the journal/transport performs.
    const round = JSON.parse(JSON.stringify(serialized)) as {
      cause: { stack?: string };
    };
    expect(round.cause.stack).toBe(underlying.stack);
  });
});

describe("deserializeError", () => {
  it("rebuilds an Error instance with name, message, and stack", () => {
    const err = new TypeError("boom");
    const round = deserializeError(serializeError(err)) as Error;
    expect(round).toBeInstanceOf(Error);
    expect(round.name).toBe("TypeError");
    expect(round.message).toBe("boom");
    expect(round.stack).toBe(err.stack);
  });

  it("restores own properties and a nested cause", () => {
    const err = new Error("wrapper", { cause: new Error("root") }) as Error & {
      code?: string;
    };
    err.code = "E_FAIL";
    const round = deserializeError(serializeError(err)) as Error & {
      code?: string;
      cause?: unknown;
    };
    expect(round.code).toBe("E_FAIL");
    expect(round.cause).toBeInstanceOf(Error);
    expect((round.cause as Error).message).toBe("root");
  });

  it("passes non-error values through", () => {
    expect(deserializeError("boom")).toBe("boom");
    expect(deserializeError(42)).toBe(42);
    expect(deserializeError(null)).toBe(null);
  });

  it("is pure: the same serialized input yields an equivalent error", () => {
    const serialized = serializeError(new TypeError("boom"));
    const a = deserializeError(serialized) as Error;
    const b = deserializeError(serialized) as Error;
    expect(a.name).toBe(b.name);
    expect(a.message).toBe(b.message);
    expect(a.stack).toBe(b.stack);
  });
});

describe("guardErrorCause", () => {
  function richCause(): Error & { statusCode?: number; requestId?: string } {
    const err = new TypeError("rate limited") as TypeError & {
      statusCode?: number;
      requestId?: string;
    };
    err.statusCode = 429;
    err.requestId = "req_123";
    return err;
  }

  function newGuard(): DeterminismGuard {
    const guard = new DeterminismGuard();
    guard.setLogging(false);
    return guard;
  }

  it("exposes blessed fields in GUARDED mode", () => {
    const guard = newGuard();
    const cause = guardErrorCause(richCause(), guard) as Record<
      string,
      unknown
    >;
    guard.runGuarded(() => {
      expect(cause.name).toBe("TypeError");
      expect(cause.message).toBe("rate limited");
      expect(cause.statusCode).toBe(429);
    });
  });

  it("redacts non-blessed fields in GUARDED mode", () => {
    const guard = newGuard();
    const cause = guardErrorCause(richCause(), guard) as Record<
      string,
      unknown
    >;
    guard.runGuarded(() => {
      expect(cause.stack).toBeUndefined();
      expect(cause.requestId).toBeUndefined();
      expect("requestId" in cause).toBe(false);
      expect(Object.keys(cause)).not.toContain("requestId");
    });
  });

  it("exposes every field outside GUARDED mode", () => {
    const guard = newGuard();
    const cause = guardErrorCause(richCause(), guard) as Record<
      string,
      unknown
    >;
    // No active mode (e.g. once the error has propagated out of the workflow).
    expect(typeof cause.stack).toBe("string");
    expect(cause.statusCode).toBe(429);
    expect(cause.requestId).toBe("req_123");
    // ALLOWED mode (e.g. read from inside a step).
    guard.runAllowed(() => {
      expect(typeof cause.stack).toBe("string");
      expect(cause.statusCode).toBe(429);
      expect(cause.requestId).toBe("req_123");
    });
  });

  it("keeps methods callable in GUARDED mode so the value still stringifies", () => {
    const guard = newGuard();
    const cause = guardErrorCause(richCause(), guard) as Error;
    guard.runGuarded(() => {
      expect(() => String(cause)).not.toThrow();
      expect(String(cause)).toContain("rate limited");
    });
  });

  it("does not throw when stringified or inspected in GUARDED mode", () => {
    const guard = newGuard();
    const cause = guardErrorCause(richCause(), guard);
    guard.runGuarded(() => {
      expect(() => JSON.stringify(cause)).not.toThrow();
      expect(() => inspect(cause)).not.toThrow();
    });
  });

  it("passes primitive causes through unwrapped", () => {
    const guard = newGuard();
    expect(guardErrorCause("boom", guard)).toBe("boom");
    expect(guardErrorCause(42, guard)).toBe(42);
    expect(guardErrorCause(null, guard)).toBe(null);
  });

  it("does not throw on `in` checks for an array cause in GUARDED mode", () => {
    const guard = newGuard();
    const cause = guardErrorCause([1, 2, 3], guard) as object;
    guard.runGuarded(() => {
      // `length` is a non-configurable own property; the trap must report it
      // (returning false would violate the Proxy invariant and throw), even
      // though reading its value is still redacted.
      expect(() => "length" in cause).not.toThrow();
      expect("length" in cause).toBe(true);
      // A configurable index is still redacted from `in`.
      expect("0" in cause).toBe(false);
    });
  });
});
