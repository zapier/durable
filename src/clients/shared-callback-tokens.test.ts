import type * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type * as uuid from "uuid";
import { validate as validateUuid, version as uuidVersion } from "uuid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CheckpointRequest, DurableClient } from "../types";
import { FilesystemClient } from "./filesystem";
import { MemoryClient } from "./memory";

const randomness = vi.hoisted(() => ({
  uuid: undefined as string | undefined,
  bytes: undefined as string | undefined,
}));

vi.mock("uuid", async (importOriginal) => {
  const actual = await importOriginal<typeof uuid>();
  return {
    ...actual,
    v7: () => randomness.uuid ?? actual.v7(),
  };
});

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof crypto>();
  return {
    ...actual,
    randomBytes: (size: number) =>
      randomness.bytes === undefined
        ? actual.randomBytes(size)
        : Buffer.alloc(size).fill(Buffer.from(randomness.bytes, "hex")),
  };
});

interface Harness {
  name: string;
  make(baseDir: string): DurableClient;
  reopen(client: DurableClient, baseDir: string): DurableClient;
}

const harnesses: Harness[] = [
  {
    name: "MemoryClient",
    make: () => new MemoryClient(),
    reopen: (client) => client,
  },
  {
    name: "FilesystemClient",
    make: (baseDir) => new FilesystemClient({ baseDir }),
    reopen: (_client, baseDir) => new FilesystemClient({ baseDir }),
  },
];

let baseDir: string;

beforeEach(() => {
  randomness.uuid = undefined;
  randomness.bytes = undefined;
  baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "zapier-durable-tokens-"));
});

afterEach(() => {
  fs.rmSync(baseDir, { recursive: true, force: true });
});

const uuidA = "0195c52e-f105-7abc-9234-56789abcdef0";
const uuidB = "0195c52e-f106-7def-a567-89abcdef0123";
const bytesA = "000102030405fefdfcfb80";
const bytesB = "000102030405fefdfcfb81";

const callbackOperation = {
  name: "approval",
  type: "callback",
  status: "pending",
} satisfies CheckpointRequest["operation"];

describe.each(harnesses)("$name callback tokens", ({ make, reopen }) => {
  it.each([
    { label: "initial UUID", uuid: uuidA, bytes: bytesA },
    { label: "different UUID, same random bytes", uuid: uuidB, bytes: bytesA },
    {
      label: "same UUID, different final random byte",
      uuid: uuidB,
      bytes: bytesB,
    },
  ])(
    "encodes all 11 CSPRNG bytes as 22 hex characters: $label",
    async ({ uuid, bytes }) => {
      const client = make(baseDir);
      const { id } = await client.create({ name: "callback-token", input: {} });
      randomness.uuid = uuid;
      randomness.bytes = bytes;

      const { operation } = await client.checkpoint(id, {
        lease_token: "test-lease",
        operation: callbackOperation,
      });

      expect(operation.callback_token).toMatch(/^[0-9a-f]{22}$/);
      expect(operation.callback_token).toBe(bytes);
    },
  );

  it("preserves an issued token across repeated checkpoints and reopening, and still delivers", async () => {
    let client = make(baseDir);
    const { id } = await client.create({ name: "callback-token", input: {} });
    const checkout = await client.checkout(id);
    if (!checkout.leased) throw new Error("expected an execution lease");
    const request: CheckpointRequest = {
      lease_token: checkout.lease_token,
      operation: callbackOperation,
    };
    const first = await client.checkpoint(id, request);
    const token = first.operation.callback_token;
    expect(token).toEqual(expect.any(String));

    // New entropy must not rotate a token that has already been issued.
    randomness.uuid = uuidB;
    randomness.bytes = bytesB;
    for (let attempt = 0; attempt < 2; attempt++) {
      const repeated = await client.checkpoint(id, request);
      expect(repeated.operation.callback_token).toBe(token);
    }

    client = reopen(client, baseDir);
    for (let attempt = 0; attempt < 2; attempt++) {
      const repeated = await client.checkpoint(id, request);
      expect(repeated.operation.callback_token).toBe(token);
    }

    const payload = { approved: true };
    await expect(client.callback(token!, payload)).resolves.toEqual({
      ok: true,
    });
    const after = await client.checkout(id);
    if (!after.leased) throw new Error("expected an execution lease");
    expect(after.operations).toEqual([
      expect.objectContaining({
        name: "approval",
        callback_token: token,
        status: "completed",
        payload,
      }),
    ]);
  });

  it("keeps execution IDs and lease tokens as valid UUIDv7 values", async () => {
    const client = make(baseDir);
    const { id } = await client.create({ name: "uuid-identifiers", input: {} });
    const checkout = await client.checkout(id);
    if (!checkout.leased) throw new Error("expected an execution lease");

    for (const value of [id, checkout.lease_token]) {
      expect(validateUuid(value)).toBe(true);
      expect(uuidVersion(value)).toBe(7);
    }
  });
});
