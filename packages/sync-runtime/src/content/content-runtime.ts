import { wasmPath } from "../rules/wasm-path";
import { cancelSharedReads, hashLocalFile } from "../bindings.js";
import { hashNativeFile, type NativeFileAccess } from "./native-files";
import {
  type HashedBytes,
  type SyncContentHasher,
} from "./content";
import { createSha256ContentHasher as createDefaultSha256ContentHasher } from "./sha256-worker-pool";

// Optional identity for callers sharing admission across runtimes or standalone reads.
export const runtimeBudget = Symbol("runtimeBudget");

function checkLimit(limit?: number) {
  if (limit !== undefined && (!Number.isFinite(limit) || limit < 0)) {
    throw new TypeError("Byte reservations must be finite and non-negative.");
  }
}

export class SharedBudget {
  private error?: Error;

  constructor(readonly limit?: number) {
    checkLimit(limit);
  }

  get reason() { return this.error; }

  dispose(reason = new Error("Bytes-in-flight budget was disposed.")) {
    if (this.error) return;
    this.error = reason;
    cancelSharedReads(this);
  }
}

export function createBytesInFlightBudget(limit?: number): SharedBudget {
  return new SharedBudget(limit);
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
  byteBudget?: SharedBudget;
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
  private shared?: SharedBudget;
  private readonly limit?: number;
  private readonly ownsHasher: boolean;
  private readonly ownsByteBudget: boolean;
  private disposed = false;

  constructor(options: SyncContentRuntimeOptions = {}) {
    if (!options.byteBudget) checkLimit(options.maxBytesInFlight);
    this.ownsHasher = !options.hasher;
    this.ownsByteBudget = !options.byteBudget;
    this.nativeFiles = options.nativeFiles;
    this.hasher = options.hasher ?? createDefaultSha256ContentHasher();
    this.shared = options.byteBudget;
    this.limit = options.maxBytesInFlight;
  }

  get [runtimeBudget](): SharedBudget {
    if (!this.shared) {
      this.shared = createBytesInFlightBudget(this.limit);
      if (this.disposed) this.shared.dispose();
    }
    return this.shared;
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
    return hashLocalFile(this[runtimeBudget], this.localReader(readBytes), wasmPath(path), size);
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }

    this.disposed = true;
    if (this.ownsByteBudget) this.shared?.dispose();
    if (this.ownsHasher) {
      await this.hasher.dispose?.();
    }
  }
}
