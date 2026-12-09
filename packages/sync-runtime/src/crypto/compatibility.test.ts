import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as vaultCrypto from "@synch/vault-crypto";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  createSyncCryptoContext, decryptSyncBlob, decryptSyncMetadata, encryptSyncBlob, encryptSyncMetadata,
} from "../test-support/crypto";
import { deriveNativeUsageKey, deriveUsageKey } from "./usage-key";
import vectors from "../../fixtures/crypto.json";

const key = vaultCrypto.decodeBase64(vectors.vaultKeyBase64);
const metadataCases = vectors.metadata.map(({ context, ...rest }) => {
  const { op } = context;
  if (op !== "upsert" && op !== "delete") throw new Error("Invalid fixture operation");
  return { ...rest, context: { ...context, op } } as const;
});
const [upsert] = metadataCases;

function replayNonce(nonce: Uint8Array) {
  const random = vi.spyOn(vaultCrypto, "randomBytes").mockImplementationOnce(length => {
    expect(length).toBe(12);
    return nonce.slice();
  });
  onTestFinished(() => { random.mockRestore(); });
}

describe("sync format compatibility with 48f0f650", () => {
  it.each(vectors.hkdf)("derives the same $info key on both hosts", async ({ info, keyBase64 }) => {
    expect(vaultCrypto.encodeBase64(deriveNativeUsageKey(crypto, key, info))).toBe(keyBase64);

    const root = await globalThis.crypto.subtle.importKey("raw", vaultCrypto.toArrayBuffer(key), "HKDF", false, ["deriveKey"]);
    const derived = await deriveUsageKey(root, info);
    // WebCrypto keeps derived keys non-extractable. Compare tags for an empty test message.
    const iv = new Uint8Array(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", vaultCrypto.decodeBase64(keyBase64), iv);
    cipher.final();
    const tag = await globalThis.crypto.subtle.encrypt({ name: "AES-GCM", iv }, derived, new Uint8Array());
    expect(new Uint8Array(tag)).toEqual(new Uint8Array(cipher.getAuthTag()));
  });

  it.each(metadataCases)("reads and reproduces v1 $context.op metadata", async ({ context, metadata, envelope }) => {
    const wire = JSON.stringify(envelope);
    await expect(decryptSyncMetadata(key, wire, context)).resolves.toEqual(metadata);
    replayNonce(vaultCrypto.decodeBase64(envelope.nonce));
    await expect(encryptSyncMetadata(key, metadata, context)).resolves.toBe(wire);
  });

  it.each(vectors.blobs)("reads and reproduces the v2 $blobId envelope", async ({ blobId, plaintextBase64, envelopeBase64 }) => {
    const bytes = vaultCrypto.decodeBase64(plaintextBase64);
    const wire = vaultCrypto.decodeBase64(envelopeBase64);
    await expect(decryptSyncBlob(key, wire, { blobId })).resolves.toEqual(bytes);
    replayNonce(wire.subarray(5, 17));
    await expect(encryptSyncBlob(key, bytes, { blobId })).resolves.toEqual(wire);
  });

  it("matches the original v2 writer across native read boundaries", async () => {
    const directory = await fs.mkdtemp(join(tmpdir(), "synch-format-"));
    onTestFinished(() => fs.rm(directory, { recursive: true, force: true }));
    const host = { fs, crypto, resolve: (name: string) => join(directory, name) };
    // Fixed fixture length, independent of the current native buffer size.
    const { length: size, fillByte, nonceBase64, blobId, envelopeSha256 } = vectors.largeBlob;
    await fs.writeFile(host.resolve("large"), new Uint8Array(size).fill(fillByte));
    const context = createSyncCryptoContext(key);
    onTestFinished(() => context.dispose());
    replayNonce(vaultCrypto.decodeBase64(nonceBase64));
    const sealed = await context.encryptFile(host, "large", size, { blobId });
    expect(crypto.createHash("sha256").update(sealed.encryptedBytes).digest("hex"))
      .toBe(envelopeSha256);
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

  it.each(vectors.invalidBlobs)("rejects $name", async ({ blobId, envelopeBase64 }) => {
    await expect(decryptSyncBlob(key, vaultCrypto.decodeBase64(envelopeBase64), { blobId })).rejects.toThrow();
  });
});
