import { SyncStateChangedError, type SyncVaultFile } from "@synch/sync-runtime/vault";
import type { DataAdapter, Stat } from "obsidian";

export async function readAdapterBytes(adapter: DataAdapter, path: string): Promise<Uint8Array> {
  return new Uint8Array(await adapter.readBinary(path));
}

// Unindexed files have only a stored path. Indexed scans also check the live
// TFile against the listed path to detect renames.
export function adapterFile(adapter: DataAdapter, path: string, stat: Stat): SyncVaultFile {
  return { path, mtime: stat.mtime, size: stat.size, readBytes: () => readAdapterBytes(adapter, path) };
}

// Bound the number of paths serialized into Wasm per rule check.
export const PATH_BATCH_SIZE = 500;
const STAT_CONCURRENCY = 4;

// A metadata poll may overlap a manual scan. Share slots between hidden
// folders and settings on the same adapter, without blocking other vaults.
const scanStats = new WeakMap<DataAdapter, { active: number; waiting: (() => void)[] }>();

async function scanStat(adapter: DataAdapter, path: string): Promise<Stat | null> {
  let slots = scanStats.get(adapter);
  if (!slots) {
    slots = { active: 0, waiting: [] };
    scanStats.set(adapter, slots);
  }
  if (slots.active < STAT_CONCURRENCY) slots.active++;
  else await new Promise<void>(resolve => slots.waiting.push(resolve));
  try {
    return await adapter.stat(path);
  } finally {
    const next = slots.waiting.shift();
    if (next) next();
    else slots.active--;
  }
}

type PathFilter = (paths: readonly string[]) => Uint8Array;

function* selected(paths: string[], filter: PathFilter) {
  for (let offset = 0; offset < paths.length; offset += PATH_BATCH_SIZE) {
    const batch = paths.slice(offset, offset + PATH_BATCH_SIZE);
    const included = filter(batch);
    for (const [index, path] of batch.entries()) {
      if (included[index]) yield path;
    }
  }
}

async function statFiles(adapter: DataAdapter, paths: string[], onFile: (file: SyncVaultFile) => void) {
  // Drain every started read before a failed listing can be retried. Results
  // stay in listing order even if the adapter answers out of order.
  const results = await Promise.allSettled(paths.map(async path => {
    const stat = await scanStat(adapter, path);
    // A missing entry may be the destination of a rename. Retry the whole listing.
    if (stat?.type !== "file") throw new SyncStateChangedError();
    return adapterFile(adapter, path, stat);
  }));
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
    onFile(result.value);
  }
}

export async function scanAdapterFolder(
  adapter: DataAdapter,
  root: string,
  options: {
    filterFolders: PathFilter;
    filterFiles: PathFilter;
    onFile: (file: SyncVaultFile) => void;
  },
): Promise<void> {
  const rootStat = await scanStat(adapter, root);
  if (!rootStat && await adapter.exists(root)) throw new SyncStateChangedError();
  if (rootStat?.type !== "folder") return;

  // A plugin directory often has just one selected file. Fill a small
  // batch across directories without parallelizing directory traversal.
  const pending: string[] = [];
  async function visit(folder: string): Promise<void> {
    const listed = await adapter.list(folder);
    for (const child of selected(listed.folders, options.filterFolders)) await visit(child);
    for (const path of selected(listed.files, options.filterFiles)) {
      pending.push(path);
      if (pending.length === STAT_CONCURRENCY) {
        await statFiles(adapter, pending, options.onFile);
        pending.length = 0;
      }
    }
  }

  await visit(root);
  if (pending.length) await statFiles(adapter, pending, options.onFile);
}
