import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { configureDurable, getConfig, resetConfig } from "./config";

describe("waitInProcessThresholdSeconds / waitInProcessBudgetSeconds", () => {
  const ENV_KEY = "ZAPIER_DURABLE_WAIT_INPROCESS_THRESHOLD_SECONDS";
  const BUDGET_ENV_KEY = "ZAPIER_DURABLE_WAIT_INPROCESS_BUDGET_SECONDS";
  let saved: string | undefined;
  let savedBudget: string | undefined;

  beforeEach(() => {
    saved = process.env[ENV_KEY];
    savedBudget = process.env[BUDGET_ENV_KEY];
    delete process.env[ENV_KEY];
    delete process.env[BUDGET_ENV_KEY];
    resetConfig();
  });

  afterEach(() => {
    if (saved === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = saved;
    if (savedBudget === undefined) delete process.env[BUDGET_ENV_KEY];
    else process.env[BUDGET_ENV_KEY] = savedBudget;
    resetConfig();
  });

  it("defaults to disabled (0) when the env var is unset", () => {
    expect(getConfig().waitInProcessThresholdSeconds).toBe(0);
  });

  it("defaults to disabled (0) for a non-numeric env value", () => {
    process.env[ENV_KEY] = "not-a-number";
    resetConfig();
    expect(getConfig().waitInProcessThresholdSeconds).toBe(0);
  });

  it("defaults to disabled (0) for values below 1", () => {
    for (const value of ["0", "-5"]) {
      process.env[ENV_KEY] = value;
      resetConfig();
      expect(getConfig().waitInProcessThresholdSeconds).toBe(0);
    }
  });

  it("parses a valid positive integer from the env var", () => {
    process.env[ENV_KEY] = "5";
    resetConfig();
    expect(getConfig().waitInProcessThresholdSeconds).toBe(5);
  });

  it("defaults waitInProcessBudgetSeconds to 120 with no env var", () => {
    expect(getConfig().waitInProcessBudgetSeconds).toBe(120);
  });

  it("defaults waitInProcessBudgetSeconds to 120 for a non-numeric env value", () => {
    process.env[BUDGET_ENV_KEY] = "not-a-number";
    resetConfig();
    expect(getConfig().waitInProcessBudgetSeconds).toBe(120);
  });

  it("defaults waitInProcessBudgetSeconds to 120 for values below 1", () => {
    for (const value of ["0", "-5"]) {
      process.env[BUDGET_ENV_KEY] = value;
      resetConfig();
      expect(getConfig().waitInProcessBudgetSeconds).toBe(120);
    }
  });

  it("parses a valid positive integer for waitInProcessBudgetSeconds from the env var", () => {
    process.env[BUDGET_ENV_KEY] = "45";
    resetConfig();
    expect(getConfig().waitInProcessBudgetSeconds).toBe(45);
  });

  it("both fields are overridable via configureDurable", () => {
    configureDurable({
      waitInProcessThresholdSeconds: 3,
      waitInProcessBudgetSeconds: 10,
    });
    expect(getConfig().waitInProcessThresholdSeconds).toBe(3);
    expect(getConfig().waitInProcessBudgetSeconds).toBe(10);
  });
});
