import { describe, expect, it } from "vitest";
import {
  classifyError,
  heldReasonFor,
  type ErrorClassification,
} from "./errorClassification";

function coded(message: string, fields: object): Error {
  return Object.assign(new Error(message), fields);
}

function cyclicError(): Error {
  const error = new Error("a");
  (error as { cause?: unknown }).cause = new Error("b", { cause: error });
  return error;
}

const stale = { cause: "stale_authentication" } satisfies ErrorClassification;
const revoked = {
  cause: "authentication_revoked",
} satisfies ErrorClassification;
const overLimit = { cause: "over_task_limit" } satisfies ErrorClassification;
const restrictedApp = {
  cause: "access_restricted_app",
} satisfies ErrorClassification;
const bannedAction = {
  cause: "banned_app_action",
} satisfies ErrorClassification;

describe("classifyError", () => {
  it.each<[string, unknown, ErrorClassification]>([
    ["an ordinary error", new Error("boom"), { cause: "unknown" }],
    ["a string throw", "boom", { cause: "unknown" }],
    ["null", null, { cause: "unknown" }],
    ["undefined", undefined, { cause: "unknown" }],
    [
      "a numeric statusCode",
      coded("rate limited", { statusCode: 429 }),
      { cause: "unknown", statusCode: 429 },
    ],
    [
      "a non-numeric statusCode as absent",
      coded("weird", { statusCode: "429" }),
      { cause: "unknown" },
    ],
    [
      "a malformed errors field as unknown",
      coded("weird", { errors: "nope" }),
      { cause: "unknown" },
    ],
    // Codes resolve through the Map only — never Object.prototype, and never
    // the message text.
    [
      "prototype-named codes as unknown",
      coded("weird", {
        errors: [{ code: "constructor" }, { code: "toString" }],
      }),
      { cause: "unknown" },
    ],
    [
      "a code-like message as unknown",
      new Error("authentication_error"),
      { cause: "unknown" },
    ],
    [
      "authentication_error as stale authentication",
      coded("Please reconnect.", {
        errors: [{ code: "authentication_error" }],
      }),
      stale,
    ],
    [
      "a matching code among several",
      coded("two failures", {
        errors: [
          { code: "some_other_error" },
          { code: "authentication_error" },
        ],
      }),
      stale,
    ],
    // Actions API formats InvokeFailure.AUTHENTICATION_ACCESS as
    // authentication_access_error.
    [
      "authentication_access_error as authentication revoked",
      coded("Auth access disallowed.", {
        errors: [{ code: "authentication_access_error" }],
      }),
      revoked,
    ],
    // Relay stale authentication
    [
      "REFRESH_AUTH_FAILED for Relay stale authentication",
      coded("Could not refresh authentication", {
        statusCode: 401,
        errors: [
          {
            status: 401,
            code: "REFRESH_AUTH_FAILED",
            title: "Relay Auth Error",
            detail: "Could not refresh authentication",
          },
        ],
      }),
      { ...stale, statusCode: 401 },
    ],
    // Relay auth access revoked
    [
      "AUTH_TEMPLATE_NOT_FOUND for Relay authentication revoked",
      coded("Auth access disallowed", {
        statusCode: 404,
        errors: [
          {
            status: 404,
            code: "AUTH_TEMPLATE_NOT_FOUND",
            title: "Proxy API Error",
            detail: "Auth access disallowed",
          },
        ],
      }),
      { ...revoked, statusCode: 404 },
    ],
    // Actions API insufficient_tasks maps to the server cause over_task_limit.
    [
      "insufficient_tasks as over task limit",
      coded("Task limits for this account have been reached.", {
        statusCode: 402,
        errors: [{ code: "insufficient_tasks", title: "Insufficient Tasks" }],
      }),
      { ...overLimit, statusCode: 402 },
    ],
    // Zapier's held-run event/API vocabulary uses restricted_app for
    // blacklisted/restricted apps.
    [
      "restricted_app as app restriction",
      coded("This app is restricted for your account.", {
        errors: [{ code: "restricted_app" }],
      }),
      restrictedApp,
    ],
    [
      "banned_app_action as app restriction",
      coded("Unable to execute restricted action.", {
        errors: [{ code: "banned_app_action" }],
      }),
      bannedAction,
    ],
    // Wrapped errors classify through the cause chain, keeping the matching
    // level's statusCode; an unmatched chain keeps the top-level statusCode.
    [
      "a coded error wrapped as a cause",
      new Error("notify failed", {
        cause: coded("Please reconnect.", {
          statusCode: 401,
          errors: [{ code: "authentication_error" }],
        }),
      }),
      { ...stale, statusCode: 401 },
    ],
    [
      "an unmatched wrapper by its own statusCode",
      coded("notify failed", { statusCode: 500, cause: new Error("db down") }),
      { cause: "unknown", statusCode: 500 },
    ],
    // Bounded walk: a cyclic cause chain terminates.
    ["a cyclic cause chain as unknown", cyclicError(), { cause: "unknown" }],
    // The detail field rides the error that carries the code (the SDK stamps
    // connection/app/action at the throw site), and becomes the hold's detail.
    [
      "a coded error with a connection id",
      coded("Please reconnect.", {
        errors: [{ code: "authentication_error" }],
        connectionId: "auth-123",
      }),
      { ...stale, detail: "auth-123" },
    ],
    [
      "a numeric connection id as a string detail",
      coded("Please reconnect.", {
        errors: [{ code: "authentication_error" }],
        connectionId: 777,
      }),
      { ...stale, detail: "777" },
    ],
    [
      "a wrapped coded error keeps the matching level's detail",
      new Error("notify failed", {
        cause: coded("Please reconnect.", {
          errors: [{ code: "authentication_error" }],
          connectionId: "auth-123",
        }),
      }),
      { ...stale, detail: "auth-123" },
    ],
    [
      "a restricted app error with an app key",
      coded("This app is restricted for your account.", {
        errors: [{ code: "restricted_app" }],
        appKey: "SlackCLIAPI",
      }),
      { ...restrictedApp, detail: "SlackCLIAPI" },
    ],
    [
      "a banned action error with an action key",
      coded("Unable to execute restricted action.", {
        errors: [{ code: "banned_app_action" }],
        actionKey: "send_message",
      }),
      { ...bannedAction, detail: "send_message" },
    ],
    // The detail field is cause-scoped: a banned action reads the action key,
    // not a sibling app key...
    [
      "a banned action error with only an app key has no detail",
      coded("Unable to execute restricted action.", {
        errors: [{ code: "banned_app_action" }],
        appKey: "SlackCLIAPI",
      }),
      bannedAction,
    ],
    // ...and a cause with no detail field ignores identifying fields entirely.
    [
      "an over task limit error with a connection id has no detail",
      coded("Task limits for this account have been reached.", {
        errors: [{ code: "insufficient_tasks" }],
        connectionId: "auth-123",
      }),
      overLimit,
    ],
    [
      "a connection id without a matching code stays unknown",
      coded("boom", { connectionId: "auth-123" }),
      { cause: "unknown" },
    ],
  ])("classifies %s", (_case, error, expected) => {
    expect(classifyError({ error })).toEqual(expected);
  });
});

describe("heldReasonFor", () => {
  it("holds user-actionable causes", () => {
    expect(heldReasonFor("stale_authentication")).toBe("stale_authentication");
    expect(heldReasonFor("authentication_revoked")).toBe(
      "authentication_revoked",
    );
    expect(heldReasonFor("over_task_limit")).toBe("over_task_limit");
    expect(heldReasonFor("access_restricted_app")).toBe("app_restriction");
    expect(heldReasonFor("banned_app_action")).toBe("banned_app_action");
  });

  it("does not hold a cause absent from the hold policy", () => {
    expect(heldReasonFor("unknown")).toBeUndefined();
  });
});
