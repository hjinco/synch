import type { PhysicalObject } from "../../domain/blobs/model";

// A checksum rejection proves this PUT did not create an object.
// A transport failure cannot give that guarantee and must throw instead.
export type CiphertextPutResult = "stored" | "verify" | "absent" | "checksum_mismatch";

// Only put() may make the object visible, after the durable write pin.
export type StreamingUpload = {
  prepare?(key: string, sizeBytes: number, checksum: Uint8Array): Promise<void>;
  put(key: string, sizeBytes: number, checksum: Uint8Array): Promise<CiphertextPutResult>;
};

export interface CiphertextStorage {
  readonly verifiesPutChecksum?: true;
  openCiphertext?(
    body: ReadableStream<Uint8Array>,
    signal?: AbortSignal,
  ): StreamingUpload & {
    close(): Promise<void> | void;
  };
  // "stored" attests that this exact buffer was persisted. Fall back to a
  // bounded read when a backend cannot attest to its checksum on PUT.
  putCiphertext(
    key: string,
    bytes: Uint8Array<ArrayBuffer>,
    checksum: Uint8Array<ArrayBuffer>,
  ): Promise<CiphertextPutResult>;
  download(key: string, signal?: AbortSignal): Promise<ReadableStream<Uint8Array> | null>;
  exists(key: string, signal?: AbortSignal): Promise<boolean>;
  // Recovery may find a local rename whose directory flush was interrupted.
  ensureDurable?(key: string): Promise<void>;
  // Only exclusive local storage can rule out a late write after a restart.
  readonly authoritativeAbsence?: boolean;
}

export interface BlobObjectRepository extends CiphertextStorage {
  delete(key: string): Promise<void>;
  deleteMany(keys: readonly string[]): Promise<{ failedKeys: readonly string[] }>;
  deleteByPrefix(prefix: string): Promise<void>;
}

export interface BlobObjectKeyBuilder {
  blobObjectKey(vaultId: string, blobId: string, physical?: PhysicalObject): string;
  blobObjectKeyPrefix(vaultId: string): string;
}
