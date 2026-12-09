import { wasmPath } from "../rules/wasm-path";
import { wasmRuntime } from "../wasm";
import { hashNativeFile, type NativeFileAccess } from "./native-files";
import {
  type HashedBytes,
  type SyncContentHasher,
} from "./content";
import type { ByteBudget, ContentReservation } from "../bindings.js";
import { createSha256ContentHasher as createDefaultSha256ContentHasher } from "./sha256-worker-pool";

export type { ContentReservation } from "../bindings.js";

export function createBytesInFlightBudget(limit?: number): ByteBudget {
  return new (wasmRuntime().ByteBudget)(limit);
}

export interface LocalReader extends ReturnType<SyncContentRuntime["fileAccess"]> {
  hashListed(handle: number): Promise<string>;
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

  fileAccess() {
    return {
      memory: () => this.shareBudget(),
      native: () => this.openNativeReader(),
      hashStream: hashNativeFile,
    };
  }

  localReader(readBytes: (handle: number) => Promise<Uint8Array>): LocalReader {
    return {
      ...this.fileAccess(),
      hashListed: async handle => (await this.hashAndReturnBytes(await readBytes(handle))).hash,
    };
  }

  async hashFile(path: string, size: number, readBytes: () => Promise<Uint8Array>) {
    return wasmRuntime().hashLocalFile(this.localReader(readBytes), wasmPath(path), size);
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }

    this.disposed = true;
    if (this.ownsByteBudget) this.byteBudget.dispose();
    if (this.ownsHasher) {
      await this.hasher.dispose?.();
    }
  }
}
