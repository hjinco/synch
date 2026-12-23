import { SyncStateChangedError, type SyncVaultFile } from "@synch/sync-runtime/vault";
import type { DataAdapter, Stat } from "obsidian";

export async function readAdapterBytes(adapter: DataAdapter, path: string): Promise<Uint8Array> {
  return new Uint8Array(await adapter.readBinary(path));
}

// Unindexed files have only a stored path. Indexed scans also check the live
// TFile against the listed path to detect renames.
export function adapterFile(adapter: DataAdapter, path: string, stat: Stat): SyncVaultFile {
  return {
    path,
    mtime: stat.mtime,
    size: stat.size,
    readBytes: () => readAdapterBytes(adapter, path),
  };
}

export const DEFAULT_SCAN_CONCURRENCY = 8;

export interface ScanAdapterFolderOptions {
  includeFolder?(path: string): boolean;
  includeFile(path: string): boolean;
  onFile(file: SyncVaultFile): void;
  concurrency?: number;
}

class BoundedTaskPool {
  private readonly queue: Array<() => Promise<void>> = [];
  private active = 0;
  private failed = false;
  private firstError: unknown;
  private settled = false;
  private resolveDrain?: () => void;
  private rejectDrain?: (reason?: unknown) => void;

  constructor(private readonly concurrency: number) {
    if (!Number.isInteger(concurrency) || concurrency < 1) {
      throw new RangeError(`Invalid scan concurrency: ${concurrency}`);
    }
  }

  get aborted(): boolean {
    return this.failed;
  }

  enqueue(task: () => Promise<void>): void {
    if (this.failed) return;
    this.queue.push(task);
    this.pump();
  }

  async drain(): Promise<void> {
    if (this.failed) {
      this.settled = true;
      throw this.firstError;
    }
    if (this.active === 0 && this.queue.length === 0) {
      this.settled = true;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      this.resolveDrain = resolve;
      this.rejectDrain = reject;
    });
  }

  private pump(): void {
    while (!this.failed && this.active < this.concurrency && this.queue.length > 0) {
      const task = this.queue.shift();
      if (!task) break;
      this.active++;
      void Promise.resolve()
        .then(task)
        .then(
          () => {
            this.active--;
            if (!this.failed) this.pump();
            this.finishIfIdle();
          },
          (error: unknown) => {
            this.active--;
            if (!this.failed) {
              this.failed = true;
              this.firstError = error;
              this.queue.length = 0;
              if (!this.settled) {
                this.settled = true;
                this.rejectDrain?.(error);
              }
            }
          },
        );
    }
  }

  private finishIfIdle(): void {
    if (!this.failed && !this.settled && this.active === 0 && this.queue.length === 0) {
      this.settled = true;
      this.resolveDrain?.();
    }
  }
}

export async function scanAdapterFolders(
  adapter: DataAdapter,
  roots: readonly string[],
  options: ScanAdapterFolderOptions,
): Promise<void> {
  if (roots.length === 0) return;

  const pool = new BoundedTaskPool(options.concurrency ?? DEFAULT_SCAN_CONCURRENCY);

  const statFile = (path: string) => async (): Promise<void> => {
    const stat = await adapter.stat(path);
    if (pool.aborted) return;
    // A missing entry may be the destination of a rename. Retry the whole listing.
    if (stat?.type !== "file") throw new SyncStateChangedError();
    options.onFile(adapterFile(adapter, path, stat));
  };

  const visitFolder = (folder: string) => async (): Promise<void> => {
    const listed = await adapter.list(folder);
    if (pool.aborted) return;
    for (const child of listed.folders) {
      if (!options.includeFolder || options.includeFolder(child)) {
        pool.enqueue(visitFolder(child));
      }
    }
    for (const path of listed.files) {
      if (options.includeFile(path)) {
        pool.enqueue(statFile(path));
      }
    }
  };

  for (const root of roots) {
    pool.enqueue(async () => {
      const rootStat = await adapter.stat(root);
      if (pool.aborted) return;
      if (!rootStat && (await adapter.exists(root))) throw new SyncStateChangedError();
      if (pool.aborted || rootStat?.type !== "folder") return;
      pool.enqueue(visitFolder(root));
    });
  }

  await pool.drain();
}

export async function scanAdapterFolder(
  adapter: DataAdapter,
  root: string,
  options: ScanAdapterFolderOptions,
): Promise<void> {
  await scanAdapterFolders(adapter, [root], options);
}
