import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { computeResumeAt, validateWaitSeconds, WAIT_LIMITS } from "./limits";
import { DurableValidationError } from "./errors";

describe("validateWaitSeconds", () => {
  const ENV_KEY = "ZAPIER_DURABLE_TEST_MAX_WAIT_SECONDS";
  let saved: string | undefined;

  beforeEach(() => {
    saved = process.env[ENV_KEY];
    delete process.env[ENV_KEY];
  });
  afterEach(() => {
    if (saved === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = saved;
  });

  it("accepts in-range integers including the boundaries", () => {
    expect(validateWaitSeconds(WAIT_LIMITS.MIN_SECONDS)).toBe(1);
    expect(validateWaitSeconds(WAIT_LIMITS.MAX_SECONDS)).toBe(31536000);
    expect(validateWaitSeconds(60)).toBe(60);
    expect(validateWaitSeconds(5000)).toBe(5000);
  });

  it("rejects non-integer and non-finite values with a whole-number message", () => {
    for (const bad of [1.5, 0.5, NaN, Infinity, -Infinity]) {
      let thrown: unknown;
      try {
        validateWaitSeconds(bad);
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(DurableValidationError);
      expect((thrown as DurableValidationError).value).toBe(bad);
      expect((thrown as Error).message).toContain("whole number of seconds");
      expect((thrown as Error).message).toContain("seconds");
    }
  });

  it("rejects out-of-range integers naming the unit as seconds", () => {
    for (const bad of [0, -5, WAIT_LIMITS.MAX_SECONDS + 1]) {
      let thrown: unknown;
      try {
        validateWaitSeconds(bad);
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(DurableValidationError);
      expect((thrown as DurableValidationError).value).toBe(bad);
      expect((thrown as Error).message).toContain(
        "between 1 and 31536000 seconds",
      );
    }
  });

  it("caps a valid value via the test env, only after validation passes", () => {
    process.env[ENV_KEY] = "10";
    expect(validateWaitSeconds(60)).toBe(10);
    // Invalid values still throw — capping never resurrects them.
    expect(() => validateWaitSeconds(0)).toThrow(DurableValidationError);
  });
});

describe("computeResumeAt", () => {
  it("returns nowMs + duration as an ISO string", () => {
    const now = 1_700_000_000_000;
    expect(computeResumeAt(now, 60)).toBe(new Date(now + 60_000).toISOString());
  });
});
