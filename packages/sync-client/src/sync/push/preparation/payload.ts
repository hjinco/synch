import type { ContentReservation } from "../../content/content-runtime";
import { FILE_CHUNK_BYTES, hashNativeFile, type NativeFileAccess } from "../../content/native-files";
import { encryptedSyncBlobSize } from "../../crypto/crypto";
import type { FileTransferLog } from "../../diagnostics/file-transfer";
import type { PushMutationDeps } from "../types";

type Source =
  | { kind: "chunks"; host: NativeFileAccess; size: number }
  | { kind: "whole"; size: number };

export function uploadSource(deps: PushMutationDeps, size: number | null): Source {
  const host = deps.contentRuntime.nativeReader(size ?? 0);
  return host && size !== null ? { kind: "chunks", host, size } : { kind: "whole", size: size ?? 0 };
}

export function uploadWorkingBytes(source: Source): number {
  const envelope = encryptedSyncBlobSize(source.size);
  // Include an HTTP body copy. The chunked reader also holds input and cipher
  // output, while WebCrypto can overlap plaintext, ciphertext and the envelope.
  return source.kind === "chunks"
    ? 2 * envelope + 2 * FILE_CHUNK_BYTES
    : source.size + 3 * envelope;
}

export function exceedsLimit(size: number, limit: number): boolean {
  return limit > 0 && encryptedSyncBlobSize(size) > limit;
}

type Payload =
  | { kind: "changed"; hash: string; size: number }
  | { kind: "tooLarge"; size: number }
  | { kind: "verified"; encryptedBytes: Uint8Array | null };

/** No plaintext escapes this function. Verify the exact bytes used for encryption,
 * including on retries where the server already has the encrypted object. */
export async function preparePayload(
  deps: PushMutationDeps,
  source: Source,
  request: {
    path: string; blobId: string; expectedHash: string; limit: number;
    reuse: Uint8Array | null | undefined;
    transfer: FileTransferLog; reservation: ContentReservation;
  },
): Promise<Payload> {
  const { path, blobId, expectedHash, limit, reuse, transfer, reservation } = request;
  if (source.kind === "chunks" && reuse === undefined && !exceedsLimit(source.size, limit)) {
    const sealed = await transfer.run("encrypt", () =>
      deps.syncCryptoContext.encryptFile(source.host, path, source.size, { blobId }));
    if (sealed.hash !== expectedHash) return { kind: "changed", hash: sealed.hash, size: source.size };
    return { kind: "verified", encryptedBytes: sealed.encryptedBytes };
  }

  if (source.kind === "chunks") {
    const hash = await transfer.run("verify", () => hashNativeFile(source.host, path, source.size), h => h === expectedHash);
    if (hash !== expectedHash) return { kind: "changed", hash, size: source.size };
    if (exceedsLimit(source.size, limit)) return { kind: "tooLarge", size: encryptedSyncBlobSize(source.size) };
    return { kind: "verified", encryptedBytes: reuse ?? null };
  }

  const input = await transfer.run("read", async () => {
    const bytes = await deps.fileReader.readBytes(path);
    transfer.observeFileSize(bytes.byteLength);
    reservation.retain(uploadWorkingBytes({ kind: "whole", size: bytes.byteLength }));
    return bytes;
  });
  const { hash, bytes } = await transfer.run(
    "verify", () => deps.contentRuntime.hashAndReturnBytes(input), result => result.hash === expectedHash,
  );
  if (hash !== expectedHash) return { kind: "changed", hash, size: bytes.byteLength };
  if (exceedsLimit(bytes.byteLength, limit)) return { kind: "tooLarge", size: encryptedSyncBlobSize(bytes.byteLength) };
  const encryptedBytes = reuse !== undefined ? reuse
    : await transfer.run("encrypt", () => deps.syncCryptoContext.encryptBlob(bytes, { blobId }));
  return { kind: "verified", encryptedBytes };
}
