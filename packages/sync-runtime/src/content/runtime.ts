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

/** A detached snapshot. The shared Rust budget owns the live limits. */
export interface ResourceLimits {
  readonly bytes: number;
  readonly protectedBytes: number;
  readonly initialBlocks: number;
  readonly maxBlocks: number;
  readonly lookahead: number;
  readonly cpuJobs: number;
  readonly diskReads: number;
  readonly httpRequests: number;
}

// A borrower cannot resize an existing queue or safely ignore a stricter cap.
export function checkBorrowedBudget(budget: SharedBudget, maximum?: number): void {
  if (maximum === undefined) return;
  const limits = budget.fixedLimits;
  if (limits && (!Number.isSafeInteger(maximum) || maximum < limits.bytes)) {
    throw new TypeError("The shared fixed budget requires a compatible byte limit.");
  }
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

  constructor({ byteBudget, maxBytesInFlight, hasher }: SyncContentRuntimeOptions = {}) {
    if (byteBudget) checkBorrowedBudget(byteBudget, maxBytesInFlight);
    this[runtimeBudget] = byteBudget ?? createBytesInFlightBudget(maxBytesInFlight);
    this.ownsHasher = !hasher;
    this.ownsByteBudget = !byteBudget;
    this.hasher = hasher ?? createDefaultSha256ContentHasher();
  }

  async hash(bytes: Uint8Array): Promise<string> {
    return await this.hasher.hash(bytes);
  }

  async hashAndReturnBytes(bytes: Uint8Array): Promise<HashedBytes> {
    return await this.hasher.hashAndReturnBytes(bytes);
  }

  async hashFile(size: number, readBytes: () => Promise<Uint8Array>) {
    return hashLocalFile(this[runtimeBudget], {
      hashListed: async () => {
        const bytes = await readBytes();
        if (bytes.buffer.byteLength > size) throw new Error("File exceeds its reservation");
        return (await this.hashAndReturnBytes(bytes)).hash;
      },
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
