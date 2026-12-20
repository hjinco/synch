import { expect, it, vi } from "bun:test";
import fixture from "../fixtures/legacy-envelopes.json";
import {
  decodeBase64,
  encodeBase64,
  encryptVaultKeyForReceiver,
  decryptTransferredVaultKey,
  keyTransferVerificationCode,
  wrapRemoteVaultKeyWithPassword,
  unwrapRemoteVaultKeyWithPassword,
} from "./index";
import { TRANSFER_ALGORITHM, TRANSFER_VERSION } from "./key-transfer-format";

// Recorded with the pre-Rust client at 3fb0af08. A same-library round trip
// would not detect a change to Argon2 lanes, AAD serialization or X-Wing framing.
it("opens pre-migration password wrappers and a pending transfer", async () => {
  const { password, binding, context, receiver } = fixture;
  const key = decodeBase64(fixture.key);
  expect(await unwrapRemoteVaultKeyWithPassword(password, fixture.v1)).toEqual(key);
  expect(await unwrapRemoteVaultKeyWithPassword(password, fixture.v2, binding)).toEqual(key);
  const transfer = {
    version: TRANSFER_VERSION,
    algorithm: TRANSFER_ALGORITHM,
    ciphertext: fixture.transfer.ciphertext,
  } as const;
  expect(fixture.transfer).toEqual(transfer);
  expect(await decryptTransferredVaultKey(transfer, receiver.privateKey, context)).toEqual(key);
  expect(await keyTransferVerificationCode(receiver.publicKey, context)).toBe(fixture.code);
});

it("rejects a receiver with a non-contributory X25519 public key", async () => {
  const publicKey = decodeBase64(fixture.receiver.publicKey);
  publicKey.fill(0, -32);
  await expect(
    encryptVaultKeyForReceiver(decodeBase64(fixture.key), encodeBase64(publicKey), fixture.context),
  ).rejects.toThrow();
});

it("uses the host AES implementation for both password wrapping and handoff", async () => {
  const encrypt = vi.spyOn(crypto.subtle, "encrypt");
  const decrypt = vi.spyOn(crypto.subtle, "decrypt");
  const digest = vi.spyOn(crypto.subtle, "digest");
  try {
    const { password, binding, context, receiver } = fixture;
    const key = decodeBase64(fixture.key);
    const envelope = await wrapRemoteVaultKeyWithPassword(password, key, {
      binding,
      kdfOverrides: { memoryKiB: 8, iterations: 1 },
    });
    expect(await unwrapRemoteVaultKeyWithPassword(password, envelope, binding)).toEqual(key);
    const transfer = await encryptVaultKeyForReceiver(key, receiver.publicKey, context);
    expect(await decryptTransferredVaultKey(transfer, receiver.privateKey, context)).toEqual(key);
    expect(await keyTransferVerificationCode(receiver.publicKey, context)).toBe(fixture.code);
    expect(encrypt).toHaveBeenCalledTimes(2);
    expect(decrypt).toHaveBeenCalledTimes(2);
    expect(digest).toHaveBeenCalledTimes(1);
    for (const [, cryptoKey] of encrypt.mock.calls) {
      expect(cryptoKey.extractable).toBe(false);
      expect(cryptoKey.usages).toEqual(["encrypt"]);
    }
  } finally {
    vi.restoreAllMocks();
  }
});
