// Deadline state machine shared by the in-process clients; mirrors the server.

import type { CheckpointRequest, Operation } from "../types";
import { computeExpiresAt, computeResumeAt } from "../limits";

function hasCallbackDeadline(op: Operation): boolean {
  return op.type === "callback" && op.timeout_seconds != null;
}

function deadlinePassed(op: Operation, nowMs: number): boolean {
  return (
    op.expires_at !== undefined && new Date(op.expires_at).getTime() <= nowMs
  );
}

export function settleElapsedDeadlines(
  ops: Operation[],
  nowMs: number,
): boolean {
  let changed = false;
  for (const op of ops) {
    if (
      hasCallbackDeadline(op) &&
      op.status === "pending" &&
      deadlinePassed(op, nowMs)
    ) {
      op.status = "expired";
      changed = true;
    }
  }
  return changed;
}

export type DeliveryVerdict =
  | "accept"
  | "expire_and_refuse"
  | "refuse_expired"
  | "refuse_settled";

export function classifyDelivery(
  op: Operation,
  nowMs: number,
): DeliveryVerdict {
  if (op.status === "expired") {
    return "refuse_expired";
  }
  if (op.status !== "pending") {
    return "refuse_settled";
  }
  if (deadlinePassed(op, nowMs)) {
    return hasCallbackDeadline(op) ? "expire_and_refuse" : "refuse_expired";
  }
  return "accept";
}

export function resolveResumeAt(
  op: CheckpointRequest["operation"],
  nowMs: number,
): string | undefined {
  if (op.type === "wait" && op.duration_seconds !== undefined) {
    return computeResumeAt(nowMs, op.duration_seconds);
  }
  return op.resume_at;
}

export function resolveDeadlineFields(
  op: CheckpointRequest["operation"],
  nowMs: number,
): Pick<Operation, "expires_at" | "timeout_seconds"> {
  if (op.type !== "callback") {
    return { expires_at: op.expires_at, timeout_seconds: undefined };
  }
  if (op.timeout_seconds !== undefined) {
    return {
      expires_at: computeExpiresAt(nowMs, op.timeout_seconds),
      timeout_seconds: op.timeout_seconds,
    };
  }
  // No-timeout callback: never synthesize a deadline — it must stay pending
  // indefinitely. The expires_at passthrough is load-bearing: it preserves a
  // real legacy v0 expires_at (client-stamped on the v0 path) so v0 journals
  // replay byte-identically.
  return {
    expires_at: op.expires_at,
    timeout_seconds: null,
  };
}

export function applyCheckpointUpdate(
  existing: Operation,
  update: CheckpointRequest["operation"],
): void {
  const settledCallback =
    existing.type === "callback" &&
    (existing.status === "completed" || existing.status === "expired");

  // Assign deadline fields unconditionally — null ?? x would flip a no-timeout callback into one with a deadline.
  Object.assign(existing, update, {
    callback_token: existing.callback_token,
    status: settledCallback ? existing.status : update.status,
    expires_at: existing.expires_at,
    timeout_seconds: existing.timeout_seconds,
  });
}
