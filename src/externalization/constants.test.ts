import { describe, it, expect } from "vitest";
import {
  DEFERRABLE_FIELDS,
  SENTINEL_PREFIX,
  isSentinelPrefix,
} from "./constants";

describe("isSentinelPrefix", () => {
  it("matches the server prefix exactly", () => {
    expect(SENTINEL_PREFIX).toBe("zd-ext:v1:");
  });

  it("returns true for prefix-matching strings", () => {
    expect(isSentinelPrefix("zd-ext:v1:foo.bar")).toBe(true);
  });

  it("returns false for non-prefixed strings (user data passthrough)", () => {
    expect(isSentinelPrefix("hello")).toBe(false);
    expect(isSentinelPrefix("zd-ext:v0:foo")).toBe(false);
    expect(isSentinelPrefix("")).toBe(false);
  });

  it("returns false for non-string values", () => {
    expect(isSentinelPrefix(null)).toBe(false);
    expect(isSentinelPrefix(undefined)).toBe(false);
    expect(isSentinelPrefix(42)).toBe(false);
    expect(isSentinelPrefix({ result: "x" })).toBe(false);
  });
});

describe("DEFERRABLE_FIELDS", () => {
  it("currently externalizes result only — mirrors server", () => {
    expect(DEFERRABLE_FIELDS).toEqual(["result"]);
  });
});
