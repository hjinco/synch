import type { ContentReservation, SyncContentRuntimeDeps } from "../content/content-runtime";
import { hashNativeFile, type NativeFileAccess } from "../content/native-files";
import type { SyncCryptoContext } from "../crypto/crypto";
import type { FileTransferLog } from "../diagnostics/file-transfer";
import { checkStoredLimit, fileSizes, uploadWorkingBytes, type FileSizes, type FileTooLarge } from "./sizes";

export interface PayloadDeps extends SyncContentRuntimeDeps {
  fileReader: { readBytes(path: string): Promise<Uint8Array> };
  syncCryptoContext: Pick<SyncCryptoContext, "encryptBlob" | "encryptFile">;
}

type Source =
  | { kind: "chunks"; host: NativeFileAccess; sizes: FileSizes }
  | { kind: "whole"; sizes: FileSizes | null };

export async function uploadSource(deps: PayloadDeps, plaintextBytes: number | null): Promise<Source> {
  if (plaintextBytes === null) return { kind: "whole", sizes: null };
  const sizes = fileSizes(plaintextBytes);
  const host = await deps.contentRuntime.nativeReader(plaintextBytes);
  return host ? { kind: "chunks", host, sizes } : { kind: "whole", sizes };
}

export type EncryptionPlan =
  | { kind: "encrypt" }
  | { kind: "reuse"; ciphertext: Uint8Array | null };

export type ChangedContent = { kind: "changed"; hash: string; sizes: FileSizes };

type Payload =
  | ChangedContent
  | FileTooLarge
  | { kind: "verified"; encryptedBytes: Uint8Array | null };

/** No plaintext escapes this function. Verify the exact bytes used for encryption,
 * including on retries where the server already has the encrypted object. */
export async function preparePayload(
  deps: PayloadDeps,
  source: Source,
  request: {
    path: string; blobId: string; expectedHash: string; maxStoredBytes: number;
    encryption: EncryptionPlan;
    transfer: FileTransferLog; reservation: ContentReservation;
  },
): Promise<Payload> {
  const { path, blobId, expectedHash, maxStoredBytes, encryption, transfer, reservation } = request;
  if (source.kind === "chunks") {
    const { sizes } = source;
    const oversized = checkStoredLimit(sizes, maxStoredBytes);
    if (encryption.kind === "encrypt" && !oversized) {
      const sealed = await transfer.run("encrypt", () =>
        deps.syncCryptoContext.encryptFile(source.host, path, sizes.plaintextBytes, { blobId }));
      if (sealed.hash !== expectedHash) return { kind: "changed", hash: sealed.hash, sizes };
      return { kind: "verified", encryptedBytes: sealed.encryptedBytes };
    }
    const hash = await transfer.run("verify", () => hashNativeFile(source.host, path, sizes.plaintextBytes), h => h === expectedHash);
    if (hash !== expectedHash) return { kind: "changed", hash, sizes };
    if (oversized) return oversized;
    return { kind: "verified", encryptedBytes: encryption.kind === "reuse" ? encryption.ciphertext : null };
  }

  const input = await transfer.run("read", async () => {
    const bytes = await deps.fileReader.readBytes(path);
    const sizes = fileSizes(bytes.byteLength);
    transfer.observeFileSize(sizes.plaintextBytes);
    reservation.retain(uploadWorkingBytes(sizes, "whole"));
    return { bytes, sizes };
  });
  const { hash, bytes } = await transfer.run(
    "verify", () => deps.contentRuntime.hashAndReturnBytes(input.bytes), result => result.hash === expectedHash,
  );
  if (hash !== expectedHash) return { kind: "changed", hash, sizes: input.sizes };
  const oversized = checkStoredLimit(input.sizes, maxStoredBytes);
  if (oversized) return oversized;
  const encryptedBytes = encryption.kind === "reuse" ? encryption.ciphertext
    : await transfer.run("encrypt", () => deps.syncCryptoContext.encryptBlob(bytes, { blobId }));
  return { kind: "verified", encryptedBytes };
}
