import { SharedBudget, hashLocalFile } from "../wasm/bindings.js";
import {
  type HashedBytes,
  type SyncContentHasher,
} from "./content";
import { createSha256ContentHasher as createDefaultSha256ContentHasher } from "./worker-pool";

// Optional identity for callers sharing admission across runtimes or standalone reads.
export const runtimeBudget = Symbol("runtimeBudget");

export { SharedBudget };

export function createBytesInFlightBudget(limit?: number): SharedBudget {
  return new SharedBudget(limit);
}

export interface LocalReader {
  hashListed(handle: number, limit?: number): Promise<string>;
}

export interface SyncContentRuntimeDeps {
  /** Shared runtime borrowed from SyncRuntime or a standalone service's caller. */
  contentRuntime: SyncContentRuntime;
}

export interface SyncContentRuntimeOptions {
  hasher?: SyncContentHasher;
  byteBudget?: SharedBudget;
  maxBytesInFlight?: number;
}

/**
 * Shared hashing and working memory admission for a sync runtime.
 * It keeps the CPU worker pool and the byte budget separate internally while
 * allowing a file reservation to outlive preparation until its final consumer.
 */
export class SyncContentRuntime {
  private readonly hasher: SyncContentHasher;
  readonly [runtimeBudget]: SharedBudget;
  private readonly ownsHasher: boolean;
  private readonly ownsByteBudget: boolean;
  private disposed = false;

  constructor(options: SyncContentRuntimeOptions = {}) {
    this[runtimeBudget] = options.byteBudget ?? createBytesInFlightBudget(options.maxBytesInFlight);
    this.ownsHasher = !options.hasher;
    this.ownsByteBudget = !options.byteBudget;
    this.hasher = options.hasher ?? createDefaultSha256ContentHasher();
  }

  async hash(bytes: Uint8Array): Promise<string> {
    return await this.hasher.hash(bytes);
  }

  async hashAndReturnBytes(bytes: Uint8Array): Promise<HashedBytes> {
    return await this.hasher.hashAndReturnBytes(bytes);
  }

  async hashFile(size: number, readBytes: () => Promise<Uint8Array>) {
    return hashLocalFile(this[runtimeBudget], {
      hashListed: async () => (await this.hashAndReturnBytes(await readBytes())).hash,
    }, size);
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }

    this.disposed = true;
    if (this.ownsByteBudget) this[runtimeBudget].dispose();
    if (this.ownsHasher) {
      await this.hasher.dispose?.();
    }
  }
}
