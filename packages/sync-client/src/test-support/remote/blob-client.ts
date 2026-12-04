import { hashBytes } from "../../sync/content/content";
import { encryptSyncBlob } from "../../sync/crypto/crypto";
import type { FileTransferLog } from "../../sync/diagnostics/file-transfer";
import type { SyncBlobClient } from "../../sync/remote/transfer/blob-client";
import { TEST_VAULT_KEY } from "../fixtures/sync";

export function createBlobClient(input: {
  blobs?: Record<string, string | Uint8Array>;
}): Pick<SyncBlobClient, "downloadBlob"> {
  return {
    async downloadBlob(_vaultId: string, blobId: string, transfer?: FileTransferLog): Promise<Uint8Array> {
      const value = input.blobs?.[blobId];
      if (value === undefined) {
        throw new Error(`missing blob fixture for ${blobId}`);
      }

      const read = async () => (typeof value === "string" ? new TextEncoder().encode(value) : value);
      return transfer ? transfer.run("download", read) : read();
    },
  };
}

export async function encryptedBlobs(files: Record<string, string | Uint8Array>) {
  const blobs: Record<string, Uint8Array> = {};
  for (const [blobId, content] of Object.entries(files)) {
    const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
    blobs[blobId] = await encryptTestBlob(blobId, bytes);
  }
  return createBlobClient({ blobs });
}

export async function encryptTestBlob(blobId: string, bytes: Uint8Array) {
  return await encryptSyncBlob(TEST_VAULT_KEY, bytes, { blobId });
}

export async function hashText(value: string): Promise<string> {
  return await hashBytes(new TextEncoder().encode(value));
}
