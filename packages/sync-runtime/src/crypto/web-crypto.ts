import { randomBytes, toArrayBuffer } from "@synch/vault-crypto";
import { hashNativeFile, type NativeFileAccess } from "../content/native-files";
import { deriveNativeUsageKey, deriveUsageKey } from "./usage-key";

/** Rust chooses when to capture the current key and how long to keep it. */
export function keySource(deps: { getRemoteVaultKey(): Uint8Array }) {
  return { webCrypto: webCryptoHost, getRemoteVaultKey: () => deps.getRemoteVaultKey() };
}

function aesGcm(nonce: Uint8Array, additionalData: Uint8Array): AesGcmParams {
  return { name: "AES-GCM", iv: toArrayBuffer(nonce), additionalData: toArrayBuffer(additionalData) };
}

/** WebCrypto keeps derived keys non-extractable. Payloads are passed as views. */
export const webCryptoHost: CryptoHost = {
  async sealFile(secret, host, path, size, frame) {
    const envelope = new Uint8Array(frame.outputSize);
    envelope.set(frame.header);
    const ciphertext = envelope.subarray(frame.header.length);
    const key = deriveNativeUsageKey(host.crypto, secret, frame.info);
    const cipher = (() => {
      try {
        return host.crypto.createCipheriv("aes-256-gcm", key, frame.nonce);
      } finally {
        key.fill(0);
      }
    })();
    cipher.setAAD(frame.aad);
    let offset = 0;
    const append = (bytes: Uint8Array) => {
      ciphertext.set(bytes, offset);
      offset += bytes.length;
    };
    const hash = await hashNativeFile(host, path, size, chunk => append(cipher.update(chunk)));
    append(cipher.final());
    append(cipher.getAuthTag());
    if (offset !== ciphertext.length) throw new Error("Unexpected encrypted file length.");
    return { hash, encryptedBytes: envelope };
  },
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

/** Primitives for the Rust sync envelope formats. Payload bytes stay in JavaScript. */
export interface CryptoHost {
  sealFile(secret: Uint8Array, host: NativeFileAccess, path: string, size: number, frame: BlobFrame):
    Promise<{ hash: string; encryptedBytes: Uint8Array }>;
  /** HKDF-SHA-256 with an empty salt, producing an AES-256-GCM key. */
  deriveAesKey(secret: Uint8Array, info: string): Promise<CryptoKey>;
  /** Resolves to `header || ciphertext || tag`. */
  seal(key: CryptoKey, nonce: Uint8Array, aad: Uint8Array, header: Uint8Array, plaintext: Uint8Array): Promise<Uint8Array>;
  /** Decrypts `sealed.subarray(start)`, which ends with the tag. */
  open(key: CryptoKey, nonce: Uint8Array, aad: Uint8Array, sealed: Uint8Array, start: number): Promise<Uint8Array>;
  random(length: number): Uint8Array;
}

/** A streaming writer emits `header`, then the ciphertext and tag for `aad`. */
export interface BlobFrame {
  outputSize: number;
  header: Uint8Array;
  nonce: Uint8Array;
  aad: Uint8Array;
  /** HKDF info for the blob key. */
  info: string;
}
