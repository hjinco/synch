import type { DataAdapter } from "obsidian";
import { copyIfAbsent, digest, ensureDirectory, StorageCheckError } from "./replacements/files";

// DataAdapter.rename can overwrite its destination. Use it only for a fresh
// trash name. A write through an open handle remains recoverable there.
export async function moveVerified(
  storage: DataAdapter, from: string, to: string | null, hash: string,
  limit: number, operation: string, signal?: AbortSignal | null, allowed: () => boolean = () => true,
): Promise<boolean> {
  if (!/^[a-f0-9-]+$/.test(operation) || !Number.isSafeInteger(limit) || limit < 0) return false;
  const dir = ".trash/synch-" + operation;
  const matches = async (path: string) => await digest(storage, path, limit) === hash;
  try {
    if (signal?.aborted) return false;
    const starting = await storage.exists(from);
    if (starting) {
      if (to !== null && await storage.exists(to)) return false;
      await ensureDirectory(storage, dir);
    } else if (!await storage.exists(dir)) return false;

    const { files } = await storage.list(dir);
    let capture: string;
    if (starting) {
      if (files.length || !await matches(from)) return false;
      capture = dir + "/" + crypto.randomUUID();
      if (await storage.exists(capture) || signal?.aborted) return false;
    } else {
      // Only the pending revision can resume this capture. Never restore
      // unknown trash contents into a live path on restart.
      if (files.length !== 1) return false;
      capture = files[0];
      if (!capture.startsWith(dir + "/") || !/^[a-f0-9-]+$/.test(capture.slice(dir.length + 1))
          || !await matches(capture)) return false;
    }

    let restore = starting;
    try {
      if (starting) {
        if (!allowed()) return false;
        await storage.rename(from, capture);
        if (!await matches(capture)) return false;
      }
      if (await storage.exists(from) || !allowed()) return false;
      if (to !== null) {
        if (await storage.exists(to)) {
          if (starting) return false;
        } else {
          if (signal?.aborted) {
            restore = false;
            return false;
          }
          if (!allowed() || !await copyIfAbsent(storage, capture, to)) return false;
        }
        if (!await matches(to) || !await matches(capture)) return false;
      }
      // Cancellation after publication leaves only the entry commit to retry.
      restore = false;
      return !await storage.exists(from) && !signal?.aborted;
    } catch (error) {
      // An adapter may report failure after moving or copying every byte.
      // Leave a verified capture in place so the next pull can finish it.
      if (starting && !await storage.exists(from) && await matches(capture)
          && (to === null || !await storage.exists(to) || await matches(to))) restore = false;
      throw error;
    } finally {
      if (restore && !await storage.exists(from) && await storage.exists(capture)) {
        await copyIfAbsent(storage, capture, from);
      }
    }
  } catch (error) {
    if (error instanceof StorageCheckError && error.code === "FILE_CHANGED") return false;
    throw error;
  }
}
