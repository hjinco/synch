import { describe, expect, it } from "bun:test";

import { encodeUtf8, hashBytes } from "@synch/sync-runtime/content";

describe("hashBytes", () => {
  it("returns SHA-256 hex digests", async () => {
    await expect(hashBytes(encodeUtf8("abc"))).resolves.toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});
