import { wasmRuntime } from "../wasm";
import { hashNativeFile, type NativeFileAccess } from "./native-files";
import {
  type HashedBytes,
  type SyncContentHasher,
} from "./content";
import type { ByteBudget, ContentReservation, RetryCache } from "../bindings.js";
import { createSha256ContentHasher as createDefaultSha256ContentHasher } from "./sha256-worker-pool";

export type { ContentReservation } from "../bindings.js";

export function createBytesInFlightBudget(limit?: number): ByteBudget {
  return new (wasmRuntime().ByteBudget)(limit);
}

export interface SyncContentRuntimeDeps {
  /** Shared runtime borrowed from SyncRuntime or a standalone service's caller. */
  contentRuntime: SyncContentRuntime;
}

export interface SyncContentRuntimeOptions {
  nativeFiles?: NativeFileAccess | (() => Promise<NativeFileAccess>);
  hasher?: SyncContentHasher;
  byteBudget?: ByteBudget;
  maxBytesInFlight?: number;
}

/**
 * Shared hashing and working memory admission for a sync runtime.
 * It keeps the CPU worker pool and the byte budget separate internally while
 * allowing a file reservation to outlive preparation until its final consumer.
 */
export class SyncContentRuntime {
  private readonly nativeFiles: SyncContentRuntimeOptions["nativeFiles"];
  private readonly hasher: SyncContentHasher;
  private readonly byteBudget: ByteBudget;
  private readonly ownsHasher: boolean;
  private readonly ownsByteBudget: boolean;
  private disposed = false;
  private readonly caches = new Set<RetryCache>();

  constructor(options: SyncContentRuntimeOptions = {}) {
    this.ownsHasher = !options.hasher;
    this.ownsByteBudget = !options.byteBudget;
    this.nativeFiles = options.nativeFiles;
    this.hasher = options.hasher ?? createDefaultSha256ContentHasher();
    this.byteBudget = options.byteBudget ?? createBytesInFlightBudget(options.maxBytesInFlight);
  }

  get hasWaitingReservations(): boolean {
    return this.byteBudget.pendingReservations > 0;
  }

  /** Reserves caller-estimated bytes; this is not a process heap measurement. */
  reserve(size: number): Promise<ContentReservation> {
    return this.byteBudget.reserve(size);
  }

  /** Unknown-size journals use oversized admission until recovery releases all buffers. */
  reserveExclusive(): Promise<ContentReservation> {
    return this.byteBudget.reserveExclusive();
  }

  /** Each upload binding has a separate cache, even when runtimes borrow the same budget. */
  createRetryCache(): RetryCache {
    if (this.disposed) throw new Error("Content runtime is disposed.");
    const cache = this.byteBudget.createRetryCache();
    this.caches.add(cache);
    return cache;
  }

  async withReservation<T>(size: number, work: () => Promise<T>): Promise<T> {
    const reservation = await this.reserve(size);
    try {
      return await work();
    } finally {
      reservation.release();
    }
  }

  async hash(bytes: Uint8Array): Promise<string> {
    return await this.hasher.hash(bytes);
  }

  async hashAndReturnBytes(bytes: Uint8Array): Promise<HashedBytes> {
    return await this.hasher.hashAndReturnBytes(bytes);
  }

  async nativeReader(size: number): Promise<NativeFileAccess | undefined> {
    if (!this.nativeFiles || !wasmRuntime().shouldStream(size)) return undefined;
    return typeof this.nativeFiles === "function" ? this.nativeFiles() : this.nativeFiles;
  }

  async hashFile(path: string, size: number, read: () => Promise<Uint8Array>, reservation?: ContentReservation) {
    const native = await this.nativeReader(size);
    if (!native) return (await this.readAndHash(size, read, reservation)).hash;
    const run = () => hashNativeFile(native, path, size);
    if (!reservation) return this.withReservation(wasmRuntime().fileChunkBytes(), run);
    reservation.retain(wasmRuntime().fileChunkBytes());
    return run();
  }

  async readAndHash(
    size: number,
    readBytes: () => Promise<Uint8Array>,
    reservation?: ContentReservation,
  ): Promise<HashedBytes> {
    return await this.withReadBytes(size, readBytes, async (bytes) =>
      await this.hashAndReturnBytes(bytes), reservation);
  }

  async withReadBytes<T>(
    size: number,
    readBytes: () => Promise<Uint8Array>,
    work: (bytes: Uint8Array) => Promise<T>,
    reservation?: ContentReservation,
  ): Promise<T> {
    if (reservation) {
      // Local conflict/merge input and UTF-16/intermediate working space. This
      // is an estimate, not a bound on the merge algorithm or process heap.
      reservation.retain(size * 8);
      const bytes = await readBytes();
      if (bytes.byteLength > size) reservation.retain((bytes.byteLength - size) * 8);
      return await work(bytes);
    }
    return await this.withReservation(size, async () => {
      return await work(await readBytes());
    });
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }

    this.disposed = true;
    for (const cache of this.caches) cache.dispose();
    this.caches.clear();
    if (this.ownsByteBudget) this.byteBudget.dispose();
    if (this.ownsHasher) {
      await this.hasher.dispose?.();
    }
  }
}
