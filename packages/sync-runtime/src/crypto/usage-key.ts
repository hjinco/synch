import { toArrayBuffer } from "@synch/vault-crypto";
import type { NativeFileAccess } from "../content/native-files";

const KEY_USAGE_SALT = new Uint8Array();

function keyInfo(usage: string) {
  return new TextEncoder().encode(usage);
}

export function deriveNativeUsageKey(host: NativeFileAccess["crypto"], key: Uint8Array, usage: string) {
  return new Uint8Array(host.hkdfSync("sha256", key, KEY_USAGE_SALT, keyInfo(usage), 32));
}

export async function deriveUsageKey(
  importedKey: CryptoKey,
  usage: string,
): Promise<CryptoKey> {
  return await crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: toArrayBuffer(KEY_USAGE_SALT),
      info: keyInfo(usage),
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
