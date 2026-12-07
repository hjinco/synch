import { randomBytes, toArrayBuffer } from "@synch/vault-crypto";
import type { CryptoHost } from "../wasm/crypto-ports";
import { deriveUsageKey } from "./usage-key";

function aesGcm(nonce: Uint8Array, additionalData: Uint8Array): AesGcmParams {
  return { name: "AES-GCM", iv: toArrayBuffer(nonce), additionalData: toArrayBuffer(additionalData) };
}

/** WebCrypto keeps derived keys non-extractable. Payloads are passed as views. */
export const webCryptoHost: CryptoHost = {
  async deriveAesKey(secret, info) {
    const root = await crypto.subtle.importKey("raw", toArrayBuffer(secret), "HKDF", false, ["deriveKey"]);
    return await deriveUsageKey(root, info);
  },
  async seal(key, nonce, aad, header, plaintext) {
    // The lib types accept only ArrayBuffer-backed views. Runtime inputs are.
    const sealed = new Uint8Array(await crypto.subtle.encrypt(aesGcm(nonce, aad), key, plaintext as BufferSource));
    if (!header.length) return sealed;
    const output = new Uint8Array(header.length + sealed.length);
    output.set(header);
    output.set(sealed, header.length);
    return output;
  },
  async open(key, nonce, aad, sealed, start) {
    return new Uint8Array(await crypto.subtle.decrypt(aesGcm(nonce, aad), key, sealed.subarray(start) as BufferSource));
  },
  // Resolve the export at call time so tests can replay recorded nonces.
  random: length => randomBytes(length),
};
