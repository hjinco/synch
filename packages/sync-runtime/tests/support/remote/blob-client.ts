import { hashBytes } from "@synch/sync-runtime/content";
import { encryptSyncBlob } from "../crypto";
import type { SyncBlobClient } from "../../../src/transport/transfer/blob-client";
import { TEST_VAULT_KEY } from "../fixtures/sync";

export function createBlobClient(input: {
  blobs?: Record<string, string | Uint8Array>;
}): Pick<SyncBlobClient, "downloadBlob"> {
  return {
    async downloadBlob(_vaultId: string, blobId: string): Promise<Uint8Array> {
      const value = input.blobs?.[blobId];
      if (value === undefined) {
        throw new Error(`missing blob fixture for ${blobId}`);
      }

      return typeof value === "string" ? new TextEncoder().encode(value) : value;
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
