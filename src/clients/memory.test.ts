import { describe, expect, it } from "vitest";
import { MemoryClient } from "./memory";
import { MockClock } from "../test-helpers/mock-clock";

describe("MemoryClient wait stamping", () => {
  it("stamps resume_at from duration_seconds on a wait checkpoint", async () => {
    const clock = new MockClock();
    const client = new MemoryClient({ clock });
    const { id } = await client.create({ name: "w", input: {} });
    const checkout = await client.checkout(id);
    if (!checkout.leased) throw new Error("expected lease");

    const { operation } = await client.checkpoint(id, {
      lease_token: checkout.lease_token,
      operation: {
        name: "pause",
        type: "wait",
        status: "pending",
        duration_seconds: 60,
      },
    });

    expect(operation.resume_at).toBe(
      new Date(clock.now() + 60_000).toISOString(),
    );
  });

  it("auto-completes the wait once the clock passes the stamped resume_at", async () => {
    const clock = new MockClock();
    const client = new MemoryClient({ clock });
    const { id } = await client.create({ name: "w", input: {} });
    const firstCheckout = await client.checkout(id);
    if (!firstCheckout.leased) throw new Error("expected lease");
    await client.checkpoint(id, {
      lease_token: firstCheckout.lease_token,
      operation: {
        name: "pause",
        type: "wait",
        status: "pending",
        duration_seconds: 60,
      },
    });

    clock.advance(60_000);
    const second = await client.checkout(id);
    if (!second.leased) throw new Error("expected lease");
    const waitOp = second.operations.find((op) => op.name === "pause");
    expect(waitOp?.status).toBe("completed");
  });

  it("passes resume_at through verbatim on a checkpoint inserted already completed", async () => {
    // The in-process wait path (ctx.wait sleeping below the configured
    // threshold) checkpoints a brand-new wait as completed with an explicit
    // resume_at, no duration_seconds. resolveResumeAt must not re-stamp it
    // from the clock the way it does for a duration_seconds wait.
    const clock = new MockClock();
    const client = new MemoryClient({ clock });
    const { id } = await client.create({ name: "w", input: {} });
    const checkout = await client.checkout(id);
    if (!checkout.leased) throw new Error("expected lease");

    const explicitResumeAt = new Date(clock.now() - 1_000).toISOString();
    const { operation } = await client.checkpoint(id, {
      lease_token: checkout.lease_token,
      operation: {
        name: "nap",
        type: "wait",
        status: "completed",
        resume_at: explicitResumeAt,
      },
    });

    expect(operation.status).toBe("completed");
    expect(operation.resume_at).toBe(explicitResumeAt);
  });
});

describe("MemoryClient inbox ensure", () => {
  it("returns the existing execution for a repeated (inbox, idempotency_key)", async () => {
    const client = new MemoryClient();
    const req = {
      name: "reply",
      input: { text: "hello" },
      inbox: "slack-replies",
      idempotency_key: "message-1",
    };

    const first = await client.create(req);
    const second = await client.create(req);

    expect(second.id).toBe(first.id);
    expect(second.inbox).toBe("slack-replies");
    expect(second.idempotency_key).toBe("message-1");
  });

  it("keys the ensure per inbox, and never dedupes without an idempotency_key", async () => {
    const client = new MemoryClient();

    const demo = await client.create({
      name: "reply",
      input: {},
      inbox: "demo",
      idempotency_key: "k",
    });
    const other = await client.create({
      name: "reply",
      input: {},
      inbox: "other",
      idempotency_key: "k",
    });
    expect(other.id).not.toBe(demo.id);

    const loose = await client.create({ name: "reply", input: {}, inbox: "d" });
    const looseAgain = await client.create({
      name: "reply",
      input: {},
      inbox: "d",
    });
    expect(looseAgain.id).not.toBe(loose.id);
  });

  it("reports the stored status when the matched execution already finished", async () => {
    const client = new MemoryClient();
    const req = {
      name: "reply",
      input: {},
      inbox: "demo",
      idempotency_key: "k",
    };
    const first = await client.create(req);
    const checkout = await client.checkout(first.id);
    if (!checkout.leased) throw new Error("expected lease");
    await client.release(first.id, {
      lease_token: checkout.lease_token,
      status: "completed",
      output: { ok: true },
    });

    expect(await client.create(req)).toMatchObject({
      id: first.id,
      status: "completed",
    });
  });
});
