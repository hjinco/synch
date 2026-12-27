import { digestToHex } from "./digest";
import { toArrayBuffer } from "@synch/vault-crypto";

export interface HashedBytes {
  hash: string;
  bytes: Uint8Array;
}

/**
 * Hashing is kept behind a small interface so browser hosts can provide a
 * worker-backed implementation while non-browser consumers can keep using
 * the WebCrypto implementation below.
 */
export interface SyncContentHasher {
  hash(bytes: Uint8Array): Promise<string>;
  /**
   * Hash bytes while returning the byte ownership to the caller. A worker
   * implementation can transfer the input buffer instead of copying it.
   */
  hashAndReturnBytes(bytes: Uint8Array): Promise<HashedBytes>;
  dispose?(): void | Promise<void>;
}

export async function hashBytes(bytes: Uint8Array): Promise<string> {
  // WebCrypto snapshots the view. Preserve its range directly so hashing
  // a recovery prefix never materializes another full-size copy first.
  const input = bytes.buffer instanceof ArrayBuffer
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : toArrayBuffer(bytes);
  const digest = await crypto.subtle.digest("SHA-256", input);
  return digestToHex(digest);
}

export function createDefaultContentHasher(): SyncContentHasher {
  return {
    hash: hashBytes,
    hashAndReturnBytes: async (bytes) => ({
      hash: await hashBytes(bytes),
      bytes,
    }),
  };
}

export function encodeUtf8(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}
