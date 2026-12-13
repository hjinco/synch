import type { SyncedEntryMetadata } from "../../src/store/entries";
import { SyncCipher } from "../wasm/crypto-fixtures.js";
import { webCryptoHost } from "../../src/crypto/web-crypto";

export { encryptedBlobSize as encryptedSyncBlobSize } from "../wasm/crypto-fixtures.js";

export type SyncCryptoErrorCode = "disposed";

export class SyncCryptoError extends Error {
  constructor(
    readonly code: SyncCryptoErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SyncCryptoError";
  }
}

export type SyncMetadataCryptoContext = {
  entryId: string;
  revision: number;
  op: "upsert" | "delete";
  blobId: string | null;
};

export type SyncBlobCryptoContext = {
  blobId: string;
};

export interface SyncCryptoContext {
  encryptMetadata(
    metadata: SyncedEntryMetadata,
    context: SyncMetadataCryptoContext,
  ): Promise<string>;
  decryptMetadata(
    encryptedMetadata: string,
    context: SyncMetadataCryptoContext,
  ): Promise<SyncedEntryMetadata>;
  encryptBlob(
    plaintext: Uint8Array,
    context: SyncBlobCryptoContext,
  ): Promise<Uint8Array>;
  decryptBlob(
    encryptedBlob: Uint8Array,
    context: SyncBlobCryptoContext,
  ): Promise<Uint8Array>;
  dispose(): void;
}

export function createSyncCryptoContext(remoteVaultKey: Uint8Array): SyncCryptoContext {
  return new VaultSyncCryptoContext(remoteVaultKey);
}

export async function encryptSyncMetadata(
  remoteVaultKey: Uint8Array,
  metadata: SyncedEntryMetadata,
  context: SyncMetadataCryptoContext,
): Promise<string> {
  return await createSyncCryptoContext(remoteVaultKey).encryptMetadata(metadata, context);
}

export async function decryptSyncMetadata(
  remoteVaultKey: Uint8Array,
  encryptedMetadata: string,
  context: SyncMetadataCryptoContext,
): Promise<SyncedEntryMetadata> {
  return await createSyncCryptoContext(remoteVaultKey).decryptMetadata(
    encryptedMetadata,
    context,
  );
}

export async function encryptSyncBlob(
  remoteVaultKey: Uint8Array,
  plaintext: Uint8Array,
  context: SyncBlobCryptoContext,
): Promise<Uint8Array> {
  return await createSyncCryptoContext(remoteVaultKey).encryptBlob(
    plaintext,
    context,
  );
}

export async function decryptSyncBlob(
  remoteVaultKey: Uint8Array,
  encryptedBlob: Uint8Array,
  context: SyncBlobCryptoContext,
): Promise<Uint8Array> {
  return await createSyncCryptoContext(remoteVaultKey).decryptBlob(
    encryptedBlob,
    context,
  );
}

/** Rust owns the envelope formats. WebCrypto or Node supplies the primitives. */
class VaultSyncCryptoContext implements SyncCryptoContext {
  private handle: SyncCipher | null = null;
  private disposed = false;

  constructor(private readonly remoteVaultKey: Uint8Array) {}

  async encryptMetadata(
    metadata: SyncedEntryMetadata,
    { entryId, revision, op, blobId }: SyncMetadataCryptoContext,
  ): Promise<string> {
    return await this.cipher().encryptMetadata(metadata.path, metadata.hash, entryId, revision, op, blobId);
  }

  async decryptMetadata(
    encryptedMetadata: string,
    { entryId, revision, op, blobId }: SyncMetadataCryptoContext,
  ): Promise<SyncedEntryMetadata> {
    return await this.cipher().decryptMetadata(encryptedMetadata, entryId, revision, op, blobId);
  }

  async encryptBlob(
    plaintext: Uint8Array,
    context: SyncBlobCryptoContext,
  ): Promise<Uint8Array> {
    return await this.cipher().encryptBlob(plaintext, context.blobId);
  }

  async decryptBlob(
    encryptedBlob: Uint8Array,
    context: SyncBlobCryptoContext,
  ): Promise<Uint8Array> {
    return await this.cipher().decryptBlob(encryptedBlob, context.blobId);
  }

  dispose(): void {
    this.disposed = true;
    // Calls may still be in flight. Garbage collection frees the Wasm handle.
    this.handle = null;
  }

  private cipher(): SyncCipher {
    if (this.disposed) {
      throw new SyncCryptoError("disposed", "Sync crypto context has been disposed.");
    }
    return this.handle ??= new SyncCipher(webCryptoHost, this.remoteVaultKey);
  }
}
