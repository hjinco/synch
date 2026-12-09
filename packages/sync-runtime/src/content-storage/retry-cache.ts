import type { ContentReservation, IdleContent, SyncContentRuntime } from "../content/content-runtime";

import { wasmRuntime } from "../wasm";

type CacheKey = { blobId: string | null; encryptedMetadata: string };

type CachedBlob = IdleContent & {
  bytes: Uint8Array;
  reservation: ContentReservation;
};

/** Optional ciphertext reuse: capped at 8 MiB and charged to the shared byte budget. */
export class PushBlobRetryCache {
  private readonly entries = new Map<string, CachedBlob>();
  private readonly index;

  constructor(private readonly runtime: SyncContentRuntime, maxBytes?: number) {
    this.index = new (wasmRuntime().RetryCache)(maxBytes);
  }

  get(mutation: CacheKey, vaultId: string): Uint8Array | null {
    const id = mutation.blobId;
    if (!id || !this.index.matches(id, vaultId, mutation.encryptedMetadata)) return null;
    return this.entries.get(id)?.bytes ?? null;
  }

  put(mutation: CacheKey, vaultId: string, bytes: Uint8Array): void {
    const blobId = mutation.blobId;
    // Wasm replaces unpaired UTF-16 surrogates. Only index IDs that round-trip.
    if (!blobId || /[\uD800-\uDFFF]/u.test(blobId)) return;
    this.delete(blobId);
    const evicted = this.index.insert(blobId, vaultId, mutation.encryptedMetadata, bytes.byteLength);
    if (!evicted) return;
    for (const id of evicted) this.delete(id);
    let reservation: ContentReservation | null = null;
    try {
      reservation = this.runtime.tryReserve(bytes.byteLength);
    } finally {
      if (!reservation) this.index.remove(blobId);
    }
    if (!reservation) return;
    const entry: CachedBlob = {
      bytes,
      reservation,
      reclaim: async () => { this.delete(blobId); },
      dispose: async () => { this.delete(blobId); },
    };
    this.entries.set(blobId, entry);
    this.runtime.registerIdleContent(entry);
  }

  delete(blobId: string): void {
    const entry = this.entries.get(blobId);
    if (!entry) return;
    this.entries.delete(blobId);
    this.index.remove(blobId);
    this.runtime.unregisterIdleContent(entry);
    entry.reservation.release();
  }
}
