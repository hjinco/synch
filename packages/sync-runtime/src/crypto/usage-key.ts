import { toArrayBuffer } from "@synch/vault-crypto";

const KEY_USAGE_SALT = new Uint8Array();

export async function deriveUsageKey(
  importedKey: CryptoKey,
  usage: string,
): Promise<CryptoKey> {
  return await crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: toArrayBuffer(KEY_USAGE_SALT),
      info: new TextEncoder().encode(usage),
    },
    importedKey,
    {
      name: "AES-GCM",
      length: 256,
    },
    false,
    ["encrypt", "decrypt"],
  );
}
