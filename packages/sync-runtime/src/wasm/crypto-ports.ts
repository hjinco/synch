import type { SyncedEntryMetadata } from "../entries";

/** Primitives for the Rust sync envelope formats. Payload bytes stay in JavaScript. */
export interface CryptoHost {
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
  header: Uint8Array;
  nonce: Uint8Array;
  aad: Uint8Array;
  /** HKDF info for the blob key. */
  info: string;
}

export type MetadataContext = {
  entryId: string;
  revision: number;
  op: "upsert" | "delete";
  blobId: string | null;
};

/** Metadata envelopes, implemented by `SyncCryptoContext`. */
export interface MetadataCrypto {
  encryptMetadata(metadata: SyncedEntryMetadata, context: MetadataContext): Promise<string>;
  decryptMetadata(encryptedMetadata: string, context: MetadataContext): Promise<SyncedEntryMetadata>;
}
