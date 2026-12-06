import type { ContentReservation, SyncContentRuntimeDeps } from "../content/content-runtime";
import { decryptSyncBlob } from "../crypto/crypto";
import type { FileTransferLog } from "../diagnostics/file-transfer";
import type { SyncBlobClient } from "../remote/transfer/blob-client";
import { downloadSizes } from "./sizes";

interface ReadDeps extends SyncContentRuntimeDeps {
  getRemoteVaultKey(): Uint8Array;
}

interface ExpectedContent {
  blobId: string;
  expectedHash: string | null;
  hashError: string;
}

function decrypt(deps: ReadDeps, blobId: string, ciphertext: Uint8Array) {
  return decryptSyncBlob(deps.getRemoteVaultKey(), ciphertext, { blobId });
}

async function verify(deps: ReadDeps, expected: ExpectedContent, plaintext: Uint8Array) {
  const result = await deps.contentRuntime.hashAndReturnBytes(plaintext);
  if (result.hash !== expected.expectedHash) throw new Error(expected.hashError);
  // A worker may have transferred the original input buffer.
  return result;
}

/** Recovery must remain possible offline, including for journal-only object IDs. */
export async function readVerifiedCiphertext(
  deps: ReadDeps, expected: ExpectedContent, ciphertext: Uint8Array,
): Promise<Uint8Array> {
  const plaintext = await decrypt(deps, expected.blobId, ciphertext);
  return (await verify(deps, expected, plaintext)).bytes;
}

interface DownloadRequest extends ExpectedContent {
  vaultId: string;
  ciphertext: "discard" | "journal" | { mergeBaseFor: string };
  sizeHint?: { storedBytes: number; error: string };
  transfer?: FileTransferLog;
  reservation?: ContentReservation;
  checkSelection?: () => void;
}

export async function downloadVerifiedContent(
  deps: ReadDeps & { blobClient: Pick<SyncBlobClient, "downloadBlob"> },
  request: DownloadRequest,
) {
  const { vaultId, blobId, sizeHint, transfer, checkSelection } = request;
  let encryptedBytes: Uint8Array | undefined;
  let plaintext: Uint8Array;
  // Drop the download buffer before hashing unless a merge base or journal needs it.
  {
    const encrypted = await deps.blobClient.downloadBlob(vaultId, blobId, transfer, checkSelection);
    checkSelection?.();
    const sizes = downloadSizes(encrypted.byteLength);
    if (sizeHint && sizes.storedBytes !== sizeHint.storedBytes) throw new Error(sizeHint.error);
    transfer?.observeFileSize(sizes.plaintextBytesHint);
    request.reservation?.retain(sizes.workingBytes);
    const open = () => decrypt(deps, blobId, encrypted);
    plaintext = await (transfer ? transfer.run("decrypt", open) : open());
    if (request.ciphertext !== "discard") encryptedBytes = encrypted;
  }
  const check = () => verify(deps, request, plaintext);
  const result = await (transfer ? transfer.run("verify", check) : check());
  const target = request.ciphertext;
  // Config restoration can still skip the write. Let the caller decide when to persist the base.
  const mergeBase = typeof target === "object" && encryptedBytes
    ? { blobId, hash: result.hash, encryptedBytes, role: "remote" as const, refEntryId: target.mergeBaseFor }
    : undefined;
  return { bytes: result.bytes, mergeBase, journalCiphertext: target === "journal" ? encryptedBytes : undefined };
}
