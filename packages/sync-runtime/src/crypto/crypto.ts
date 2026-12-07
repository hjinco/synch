import type { SyncedEntryMetadata } from "../entries";
import { hashNativeFile, type NativeFileAccess } from "../content/native-files";
import type { SyncCipher } from "../wasm/bindings.js";
import { wasmRuntime } from "../wasm/runtime";
import { deriveNativeUsageKey } from "./usage-key";
import { webCryptoHost } from "./web-crypto";

/** Exact size of the current binary envelope, including its authentication tag. */
export function encryptedSyncBlobSize(plaintextBytes: number): number {
  return wasmRuntime().encryptedBlobSize(plaintextBytes);
}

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
  encryptFile(host: NativeFileAccess, path: string, size: number, context: SyncBlobCryptoContext): Promise<{ hash: string; encryptedBytes: Uint8Array }>;
  encryptBlob(
    plaintext: Uint8Array,
    context: SyncBlobCryptoContext,
  ): Promise<Uint8Array>;
  decryptBlob(
    encryptedBlob: Uint8Array,
    context: SyncBlobCryptoContext,
  ): Promise<Uint8Array>;
  /** Another handle to the same key, for a port that passes it to Rust. */
  share(): SyncCipher;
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

  /** One v2 authentication tag covers the entire file, including across read boundaries. */
  async encryptFile(host: NativeFileAccess, path: string, size: number, context: SyncBlobCryptoContext) {
    const frame = this.cipher().blobFrame(context.blobId);
    const envelope = new Uint8Array(encryptedSyncBlobSize(size));
    envelope.set(frame.header);
    const ciphertext = envelope.subarray(frame.header.length);
    const key = deriveNativeUsageKey(host.crypto, this.remoteVaultKey, frame.info);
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

  share(): SyncCipher {
    return this.cipher().share();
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
    return this.handle ??= new (wasmRuntime().SyncCipher)(webCryptoHost, this.remoteVaultKey);
  }
}
