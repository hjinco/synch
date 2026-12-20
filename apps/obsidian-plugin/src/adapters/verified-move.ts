import type { DataAdapter } from "obsidian";
import { supportsProtectedCopy } from "./replacements/host-files";
import { copyIfAbsent, digest, ensureDirectory, StorageCheckError } from "./replacements/files";

// DataAdapter.rename can overwrite its destination. Use it only for a fresh
// trash name. A write through an open handle remains recoverable there.
export async function moveVerified(
  storage: DataAdapter,
  from: string,
  to: string | null,
  hash: string,
  limit: number,
  operation: string,
  signal?: AbortSignal | null,
  allowed: () => boolean = () => true,
): Promise<boolean> {
  if (!/^[a-f0-9-]+$/.test(operation) || !Number.isSafeInteger(limit) || limit < 0) return false;
  const dir = ".trash/synch-" + operation;
  const matches = async (path: string) => (await digest(storage, path, limit)) === hash;
  try {
    if (signal?.aborted || !(await supportsProtectedCopy(storage))) return false;
    const starting = await storage.exists(from);
    if (starting) {
      if (to !== null && (await storage.exists(to))) return false;
      await ensureDirectory(storage, dir);
    } else if (!(await storage.exists(dir))) return false;

    const { files } = await storage.list(dir);
    let capture: string;
    if (starting) {
      if (files.length || !(await matches(from))) return false;
      capture = dir + "/" + crypto.randomUUID();
      if ((await storage.exists(capture)) || signal?.aborted) return false;
    } else {
      // Only the pending revision can resume this capture. Never restore
      // unknown trash contents into a live path on restart.
      if (files.length !== 1) return false;
      capture = files[0];
      if (
        !capture.startsWith(dir + "/") ||
        !/^[a-f0-9-]+$/.test(capture.slice(dir.length + 1)) ||
        !(await matches(capture))
      )
        return false;
    }

    // A superseded replacement may need the locally chosen name back.
    // Keep the original for writes through handles opened before capture.
    if (to === from) {
      return (
        !starting &&
        allowed() &&
        !signal?.aborted &&
        (await copyIfAbsent(storage, capture, from)) &&
        (await matches(from)) &&
        (await matches(capture))
      );
    }

    let restore = starting;
    let captured = false;
    try {
      if (starting) {
        if (!allowed()) return false;
        await storage.rename(from, capture);
        captured = true;
        if (!(await matches(capture))) return false;
      }
      if ((await storage.exists(from)) || !allowed()) return false;
      if (to !== null) {
        if (await storage.exists(to)) {
          if (starting) return false;
        } else {
          if (signal?.aborted) {
            restore = false;
            return false;
          }
          if (!allowed() || !(await copyIfAbsent(storage, capture, to))) return false;
        }
        if (!(await matches(to)) || !(await matches(capture))) return false;
      }
      // Cancellation after publication leaves only the entry commit to retry.
      if (await storage.exists(from)) return false;
      restore = false;
      return !signal?.aborted;
    } catch (error) {
      // An adapter may report failure after moving or copying every byte.
      // Leave a verified capture in place so the next pull can finish it.
      if (
        starting &&
        !(await storage.exists(from)) &&
        (await matches(capture)) &&
        (to === null || !(await storage.exists(to)) || (await matches(to)))
      )
        restore = false;
      throw error;
    } finally {
      if (restore && (await storage.exists(capture))) {
        if (!(await storage.exists(from))) await copyIfAbsent(storage, capture, from);
        if (captured && (await storage.exists(from))) {
          // This capture no longer represents a pending move. Preserve it
          // for open handles without blocking a retry of the same revision.
          const saved = ".trash/synch-restored-" + crypto.randomUUID();
          if (!(await storage.exists(saved))) await storage.rename(capture, saved);
        }
      }
    }
  } catch (error) {
    if (error instanceof StorageCheckError && error.code === "FILE_CHANGED") return false;
    throw error;
  }
}
