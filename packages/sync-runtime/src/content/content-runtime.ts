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

export interface LocalReader {
  memory(): ByteBudget;
  native(): Promise<NativeFileAccess | undefined>;
  hashListed(handle: number, native?: NativeFileAccess): Promise<string>;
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

  /** The receiving Wasm operation takes ownership of this handle. */
  shareBudget(): ByteBudget {
    return this.byteBudget.share();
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

  async openNativeReader(): Promise<NativeFileAccess | undefined> {
    return typeof this.nativeFiles === "function" ? this.nativeFiles() : this.nativeFiles;
  }

  async nativeReader(size: number): Promise<NativeFileAccess | undefined> {
    return wasmRuntime().shouldStream(size) ? this.openNativeReader() : undefined;
  }

  localReader(lookup: (handle: number) => {
    path: string;
    size: number;
    readBytes(): Promise<Uint8Array>;
  }): LocalReader {
    return {
      memory: () => this.shareBudget(),
      native: () => this.openNativeReader(),
      hashListed: async (handle, native) => {
        const file = lookup(handle);
        if (native) return hashNativeFile(native, file.path, file.size);
        return (await this.hashAndReturnBytes(await file.readBytes())).hash;
      },
    };
  }

  hashFile(path: string, size: number, readBytes: () => Promise<Uint8Array>) {
    const reader = this.localReader(() => ({ path, size, readBytes }));
    return wasmRuntime().hashLocalFile(reader, size);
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
