import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as vaultCrypto from "@synch/vault-crypto";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  createSyncCryptoContext, decryptSyncBlob, decryptSyncMetadata, encryptSyncBlob, encryptSyncMetadata,
} from "./crypto";

// Captured from 48f0f650. Keep these independent of the current serializer,
// envelope constants and key derivation. Replay each nonce only in this test.
const key = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const upsert = {
  context: { entryId: "entry-1", revision: 1, op: "upsert", blobId: "blob-1" },
  metadata: { path: "Folder/note.md", hash: "hash-1" },
  envelope: {
    version: 1,
    nonce: "zd6J+Xm/zEnHvYSy",
    ciphertext: "lqom2CW+gVKfFt0Vbg8dra4j0Hyvg15QNTygxpambWmINUwlIRFglK04nfxAu8e8iyjIrof9YyXi",
  },
} as const;
const deletion = {
  context: { entryId: "entry-2", revision: 7, op: "delete", blobId: null },
  metadata: { path: "폴더/삭제.md", hash: null },
  envelope: {
    version: 1,
    nonce: "xHllk2+V74HjeWpj",
    ciphertext: "OJVA2YM2CzOwRn+jyTl3GP/c+AS0YCH8Zo4OGYZdnDj/u6Ph7k+xWVPVJxkUybIGdYt5T9nBCg==",
  },
} as const;
const binary = vaultCrypto.decodeBase64("U1lOQgK0ZnZnV0Hq7BrPa/6OAbrWeimsSvQbwA3LuGLX9Pdb");

function replayNonce(nonce: Uint8Array) {
  const random = vi.spyOn(vaultCrypto, "randomBytes").mockImplementationOnce(length => {
    expect(length).toBe(12);
    return nonce.slice();
  });
  onTestFinished(() => { random.mockRestore(); });
}

describe("sync format compatibility with 48f0f650", () => {
  it.each([upsert, deletion])("reads and reproduces v1 $context.op metadata", async ({ context, metadata, envelope }) => {
    const wire = JSON.stringify(envelope);
    await expect(decryptSyncMetadata(key, wire, context)).resolves.toEqual(metadata);
    replayNonce(vaultCrypto.decodeBase64(envelope.nonce));
    await expect(encryptSyncMetadata(key, metadata, context)).resolves.toBe(wire);
  });

  it.each([
    { blobId: "blob-1", bytes: new Uint8Array([1, 2, 3]), wire: binary },
    { blobId: "empty", bytes: new Uint8Array(), wire: vaultCrypto.decodeBase64("U1lOQgIWRt/oOrqgRrYr0Lrh40CUSGe9FWCmUm3N0RXj") },
  ])("reads and reproduces the v2 $blobId envelope", async ({ blobId, bytes, wire }) => {
    await expect(decryptSyncBlob(key, wire, { blobId })).resolves.toEqual(bytes);
    replayNonce(wire.subarray(5, 17));
    await expect(encryptSyncBlob(key, bytes, { blobId })).resolves.toEqual(wire);
  });

  it("matches the original v2 writer across native read boundaries", async () => {
    const directory = await fs.mkdtemp(join(tmpdir(), "synch-format-"));
    onTestFinished(() => fs.rm(directory, { recursive: true, force: true }));
    const host = { fs, crypto, resolve: (name: string) => join(directory, name) };
    // Fixed fixture length, independent of the current native buffer size.
    const size = 4_194_321;
    await fs.writeFile(host.resolve("large"), new Uint8Array(size).fill(0x61));
    const context = createSyncCryptoContext(key);
    onTestFinished(() => context.dispose());
    replayNonce(vaultCrypto.decodeBase64("qauUrv9EcgOibF1E"));
    const sealed = await context.encryptFile(host, "large", size, { blobId: "large" });
    expect(crypto.createHash("sha256").update(sealed.encryptedBytes).digest("hex"))
      .toBe("57e50660bdd265ecb666cbc2a1d8da584b28602915c3fbbe06d7994b7774e12d");
  });

  it.each([
    { revision: 2 }, { op: "delete" as const }, { blobId: null }, { entryId: "another" },
  ])("rejects a changed metadata binding %o", async change => {
    await expect(decryptSyncMetadata(key, JSON.stringify(upsert.envelope), {
      ...upsert.context, ...change,
    })).rejects.toThrow();
  });

  it("rejects unsupported metadata versions", async () => {
    const wire = JSON.stringify({ ...upsert.envelope, version: 2 });
    await expect(decryptSyncMetadata(key, wire, upsert.context)).rejects.toThrow("Unsupported");
  });

  it("rejects truncated, extended or modified v2 envelopes", async () => {
    const altered = binary.slice();
    altered[5] ^= 1;
    for (const wire of [binary.slice(0, 16), binary.slice(0, -1), Uint8Array.of(...binary, 0), altered]) {
      await expect(decryptSyncBlob(key, wire, { blobId: "blob-1" })).rejects.toThrow();
    }
  });
});
