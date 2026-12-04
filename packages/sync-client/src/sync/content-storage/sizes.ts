import { FILE_CHUNK_BYTES } from "../content/native-files";
import { encryptedSyncBlobSize } from "../crypto/crypto";

export interface FileSizes {
  plaintextBytes: number;
  storedBytes: number;
}

export function fileSizes(plaintextBytes: number): FileSizes {
  return { plaintextBytes, storedBytes: encryptedSyncBlobSize(plaintextBytes) };
}

export type FileTooLarge = { kind: "tooLarge"; storedBytes: number };

export function checkStoredLimit({ storedBytes }: FileSizes, maxStoredBytes: number): FileTooLarge | null {
  return maxStoredBytes > 0 && storedBytes > maxStoredBytes ? { kind: "tooLarge", storedBytes } : null;
}

export function uploadWorkingBytes({ plaintextBytes, storedBytes }: FileSizes, reader: "whole" | "chunks"): number {
  // Both paths allow for an HTTP body copy. The native reader holds two chunk
  // buffers. WebCrypto can hold the input, ciphertext and envelope together.
  return reader === "chunks"
    ? 2 * storedBytes + 2 * FILE_CHUNK_BYTES
    : plaintextBytes + 3 * storedBytes;
}

/** The v2 envelope has a fixed difference between stored and plaintext lengths.
 * A server hint can guide admission and progress. Authentication still happens on read. */
export function downloadSizes(storedBytes: number) {
  return {
    storedBytes,
    plaintextBytesHint: Math.max(0, storedBytes - encryptedSyncBlobSize(0)),
    workingBytes: 3 * storedBytes,
  };
}
