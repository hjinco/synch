import { toArrayBuffer } from "./bytes";

/** Imports and wipes an owned temporary copy of the raw key. */
export async function importAesKey(
  raw: Uint8Array,
  usages: ("encrypt" | "decrypt")[],
): Promise<CryptoKey> {
  try {
    return await crypto.subtle.importKey("raw", toArrayBuffer(raw), "AES-GCM", false, usages);
  } finally {
    raw.fill(0);
  }
}

export const vaultWebCryptoHost = {
  async seal(raw: Uint8Array, iv: Uint8Array, aad: Uint8Array, plaintext: Uint8Array) {
    const key = await importAesKey(raw, ["encrypt"]);
    return new Uint8Array(
      await crypto.subtle.encrypt(
        { name: "AES-GCM", iv: toArrayBuffer(iv), additionalData: toArrayBuffer(aad) },
        key,
        toArrayBuffer(plaintext),
      ),
    );
  },
  async open(raw: Uint8Array, iv: Uint8Array, aad: Uint8Array, ciphertext: Uint8Array) {
    const key = await importAesKey(raw, ["decrypt"]);
    return new Uint8Array(
      await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: toArrayBuffer(iv), additionalData: toArrayBuffer(aad) },
        key,
        toArrayBuffer(ciphertext),
      ),
    );
  },
  async sha256(bytes: Uint8Array) {
    return new Uint8Array(await crypto.subtle.digest("SHA-256", toArrayBuffer(bytes)));
  },
};

export type VaultCryptoHost = typeof vaultWebCryptoHost;
