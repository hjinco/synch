import { encodeBase64, randomBytes } from "@synch/vault-crypto";
import { describe, expect, it } from "bun:test";

import {
  createEncryptedSetupUri,
  decryptSetupUriPayload,
  generateTransferPassphrase,
  MAX_SETUP_URI_LENGTH,
  parseSetupUri,
  SetupUriError,
} from "./codec";

const FAST_KDF = { memoryKiB: 8, iterations: 1, parallelism: 1 };

describe("Setup URI codec", () => {
  it("encrypts and decrypts a versioned Setup URI without exposing plaintext keys or tokens", async () => {
    const key = randomBytes(32);
    const keyBase64 = encodeBase64(key);
    const passphrase = generateTransferPassphrase();

    const uri = await createEncryptedSetupUri({
      serverUrl: "https://sync.example.com/",
      vaultId: "vault-123",
      vaultName: "Personal Notes",
      remoteVaultKey: key,
      transferPassphrase: passphrase,
      kdfOverrides: FAST_KDF,
    });

    expect(passphrase).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(uri.startsWith("obsidian://synch-setup?v=1&payload=")).toBe(true);
    expect(uri.length).toBeLessThan(MAX_SETUP_URI_LENGTH);
    expect(uri).not.toContain(keyBase64);
    expect(uri).not.toContain("token");

    const parsed = parseSetupUri(uri);
    expect(parsed.version).toBe(1);
    expect(parsed.serverUrl).toBe("https://sync.example.com");
    expect(parsed.serverHost).toBe("sync.example.com");
    expect(parsed.vaultId).toBe("vault-123");
    expect(parsed.vaultName).toBe("Personal Notes");

    const decrypted = await decryptSetupUriPayload(parsed, passphrase);
    expect(Array.from(decrypted)).toEqual(Array.from(key));
  });

  it("parses protocol handler params directly", async () => {
    const key = randomBytes(32);
    const uri = await createEncryptedSetupUri({
      serverUrl: "https://sync.example.com",
      vaultId: "vault-abc",
      vaultName: "Work",
      remoteVaultKey: key,
      transferPassphrase: "valid-transfer-pass",
      kdfOverrides: FAST_KDF,
    });
    const url = new URL(uri);
    const parsed = parseSetupUri({
      action: "synch-setup",
      v: url.searchParams.get("v") ?? undefined,
      payload: url.searchParams.get("payload") ?? undefined,
    });

    expect(parsed.vaultId).toBe("vault-abc");
    const decrypted = await decryptSetupUriPayload(parsed, "valid-transfer-pass");
    expect(Array.from(decrypted)).toEqual(Array.from(key));
  });

  it("rejects an incorrect transfer passphrase", async () => {
    const key = randomBytes(32);
    const uri = await createEncryptedSetupUri({
      serverUrl: "https://sync.example.com",
      vaultId: "vault-123",
      vaultName: "Personal Notes",
      remoteVaultKey: key,
      transferPassphrase: "correct-pass",
      kdfOverrides: FAST_KDF,
    });
    const parsed = parseSetupUri(uri);

    await expect(decryptSetupUriPayload(parsed, "wrong-pass")).rejects.toThrow(SetupUriError);
  });

  it("rejects tampered vault or server metadata due to cryptographic key binding", async () => {
    const key = randomBytes(32);
    const uri = await createEncryptedSetupUri({
      serverUrl: "https://sync.example.com",
      vaultId: "vault-123",
      vaultName: "Personal Notes",
      remoteVaultKey: key,
      transferPassphrase: "transfer-key-1",
      kdfOverrides: FAST_KDF,
    });
    const parsed = parseSetupUri(uri);
    for (const tampered of [
      { ...parsed, vaultId: "vault-other" },
      { ...parsed, serverUrl: "https://different.example.com" },
      { ...parsed, vaultName: "Different name" },
    ]) {
      await expect(decryptSetupUriPayload(tampered, "transfer-key-1")).rejects.toThrow(
        SetupUriError,
      );
    }
  });

  it("refuses weak export passphrases and URLs containing credentials", async () => {
    const input = {
      serverUrl: "https://sync.example.com",
      vaultId: "vault-123",
      vaultName: "Personal Notes",
      remoteVaultKey: randomBytes(32),
      transferPassphrase: "one",
      kdfOverrides: FAST_KDF,
    };
    await expect(createEncryptedSetupUri(input)).rejects.toThrow(SetupUriError);
    await expect(
      createEncryptedSetupUri({
        ...input,
        serverUrl: "https://user:secret@sync.example.com",
        transferPassphrase: "valid-transfer-pass",
      }),
    ).rejects.toThrow(/credentials/);
  });

  it("rejects URIs exceeding 1,500 characters", async () => {
    const key = randomBytes(32);
    await expect(
      createEncryptedSetupUri({
        serverUrl: "https://sync.example.com",
        vaultId: "vault-123",
        vaultName: "A".repeat(1_200),
        remoteVaultKey: key,
        transferPassphrase: "transfer-key-1",
        kdfOverrides: FAST_KDF,
      }),
    ).rejects.toThrow(/1500/);

    expect(() => parseSetupUri(`obsidian://synch-setup?v=1&payload=${"a".repeat(1_500)}`)).toThrow(
      /1500/,
    );
  });

  it("rejects invalid scheme, unsupported version, or malformed payload", () => {
    expect(() => parseSetupUri("https://sync.example.com")).toThrow(SetupUriError);
    expect(() => parseSetupUri("obsidian://synch-setup?v=2&payload=abc")).toThrow(SetupUriError);
    expect(() => parseSetupUri("obsidian://synch-setup?v=1&payload=!!!")).toThrow(SetupUriError);
  });
});
