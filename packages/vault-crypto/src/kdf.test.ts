import { describe, expect, it } from "bun:test";

import vector from "../fixtures/wrap-key.json";
import { decodeBase64, toArrayBuffer } from "./bytes";
import { createArgon2idMetadata, deriveWrapKey } from "./kdf";

describe("vault KDF metadata", () => {
  it("derives the recorded wrapping key from a UTF-8 password", async () => {
    const actual = await deriveWrapKey(vector.password, vector.metadata);
    // Compare AES output so the production key can stay non-extractable.
    const expected = await crypto.subtle.importKey(
      "raw",
      toArrayBuffer(decodeBase64(vector.keyBase64)),
      "AES-GCM",
      false,
      ["encrypt"],
    );
    const params = { name: "AES-GCM", iv: new Uint8Array(12) };
    const probe = new Uint8Array(32);
    const seal = async (key: CryptoKey) =>
      new Uint8Array(await crypto.subtle.encrypt(params, key, probe));
    expect(await seal(actual)).toEqual(await seal(expected));
  });

  it("rejects KDF parameters that would truncate at the WASM boundary", async () => {
    for (const iterations of [1.5, 2 ** 32 + 1]) {
      await expect(
        deriveWrapKey(vector.password, { ...vector.metadata, iterations }),
      ).rejects.toThrow();
    }
  });

  it("rejects costs above the vault budget for new and received metadata", async () => {
    for (const overrides of [{ memoryKiB: 65_537 }, { iterations: 4 }]) {
      expect(() => createArgon2idMetadata(overrides)).toThrow("cost exceeds");
      await expect(
        deriveWrapKey(vector.password, { ...vector.metadata, ...overrides }),
      ).rejects.toThrow("cost exceeds");
    }
  });

  it("uses one Argon2id strength policy for new password wrappers", () => {
    const metadata = createArgon2idMetadata();

    expect(metadata).toMatchObject({
      name: "argon2id",
      memoryKiB: 65_536,
      iterations: 3,
      parallelism: 1,
    });
  });

  it("keeps explicit test overrides available", () => {
    const metadata = createArgon2idMetadata({
      memoryKiB: 8,
      iterations: 1,
      parallelism: 1,
    });

    expect(metadata).toMatchObject({
      memoryKiB: 8,
      iterations: 1,
      parallelism: 1,
    });
  });
});
