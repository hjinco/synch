import type { DataAdapter } from "obsidian";
import { writeMode } from "./replacements/host-files";
import { copyIfAbsent, digest, ensureDirectory, StorageCheckError } from "./replacements/files";

// An authentication change drops the old Wasm task while storage.rename
// can still be pending. Keep the operation visible until its last write.
const activeDisplacements = new Map<string, Promise<boolean>>();

export async function hasMoveCapture(storage: DataAdapter, operation: string): Promise<boolean> {
  const pending = activeDisplacements.get(operation);
  if (pending) await pending;
  return inspectCapture(storage, operation);
}

// Revision zero identifies a local displacement. A later server edit
// cannot change its operation ID. Native atomic renames have no such gap.
async function inspectCapture(storage: DataAdapter, operation: string): Promise<boolean> {
  if (!/^[a-f0-9-]+-0$/.test(operation)) throw new StorageCheckError("INVALID_DIRECTORY");
  const dir = ".trash/synch-" + operation;
  if (!(await storage.exists(dir))) return false;
  const { files, folders } = await storage.list(dir);
  if (folders.length || files.length > 1) throw new StorageCheckError("INVALID_DIRECTORY");
  return files.length === 1;
}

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
  const displacement = operation.endsWith("-0") && to !== null && to !== from;
  if (displacement && activeDisplacements.has(operation)) return false;
  const move = performMove(
    storage,
    from,
    to,
    hash,
    limit,
    operation,
    signal,
    allowed,
    displacement,
  );
  if (!displacement) return move;
  activeDisplacements.set(operation, move);
  try {
    return await move;
  } finally {
    activeDisplacements.delete(operation);
  }
}

// Both strategies verify the source in trash before publishing. Mobile direct
// moves consume that capture, while protected copies retain it for open handles.
async function performMove(
  storage: DataAdapter,
  from: string,
  to: string | null,
  hash: string,
  limit: number,
  operation: string,
  signal: AbortSignal | null | undefined,
  allowed: () => boolean,
  displacement: boolean,
): Promise<boolean> {
  if (!/^[a-f0-9-]+$/.test(operation) || !Number.isSafeInteger(limit) || limit < 0) return false;
  let dir = ".trash/synch-" + operation;
  const matches = async (path: string) => (await digest(storage, path, limit)) === hash;
  try {
    if (signal?.aborted) return false;
    const mode = await writeMode(storage);
    if (mode === "unsupported") return false;
    const direct = mode === "direct";
    const publish = async (source: string, destination: string) => {
      if (!direct) return copyIfAbsent(storage, source, destination);
      if ((await storage.exists(destination)) || signal?.aborted || !allowed()) return false;
      await storage.rename(source, destination);
      return !(await storage.exists(source));
    };
    // A save at the old name after capture belongs to a different
    // file. Resume from the original, leaving the new file untouched.
    const starting =
      !(displacement && (await inspectCapture(storage, operation))) && (await storage.exists(from));
    let rollback = false;
    if (starting) {
      if (to !== null && (await storage.exists(to))) return false;
      await ensureDirectory(storage, dir);
    } else {
      // An older client may have used the forward capture for a conflict
      // after a merge. A separate capture, even an empty one, takes priority.
      if (/-[0-9]+-f$/.test(operation) && !(await storage.exists(dir))) dir = dir.slice(0, -2);
      // Once a rollback has started, the forward copy may be out of date.
      // Only an equal-path restore can consume the rollback capture.
      if (!dir.endsWith("-c") && !dir.endsWith("-f") && (await storage.exists(dir + "-c"))) {
        rollback = true;
        dir += "-c";
      } else if (!(await storage.exists(dir))) return false;
    }

    const { files, folders } = await storage.list(dir);
    // An empty rollback directory can precede capture. A direct rename
    // can also consume its capture before the entry commit. In both
    // cases verify an existing destination without publishing anything.
    if (!starting && to !== from && (rollback || (direct && !files.length))) {
      return (
        !files.length &&
        !folders.length &&
        to !== null &&
        allowed() &&
        (await storage.exists(to)) &&
        (await matches(to)) &&
        !(await storage.exists(from)) &&
        !signal?.aborted &&
        allowed()
      );
    }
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
    if (to === from) {
      return (
        !starting &&
        allowed() &&
        !signal?.aborted &&
        (await publish(capture, from)) &&
        (await matches(from)) &&
        (direct || (await matches(capture)))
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
        // The journal now owns the verified capture. A new file can
        // legitimately appear at either name during publication.
        if (displacement) restore = false;
      }
      if ((!displacement && (await storage.exists(from))) || !allowed()) return false;
      if (to !== null) {
        if (await storage.exists(to)) {
          if (starting) return false;
        } else {
          if (signal?.aborted) {
            restore = false;
            return false;
          }
          if (!allowed() || !(await publish(capture, to))) return false;
        }
        if (!(await matches(to)) || (!direct && !(await matches(capture)))) return false;
      }
      // Cancellation after publication leaves only the entry commit to retry.
      if (!displacement && (await storage.exists(from))) return false;
      restore = false;
      // A protected copy remains in trash for open handles. Retire the
      // operation after publication so later saves are distinguishable
      // from files created while this capture was still unpublished.
      if (displacement && (await storage.exists(capture))) {
        const saved = ".trash/synch-restored-" + crypto.randomUUID();
        if (await storage.exists(saved)) return false;
        await storage.rename(capture, saved);
      }
      return !signal?.aborted;
    } catch (error) {
      // An adapter may report failure after moving or copying every byte.
      // Leave a verified capture in place so the next pull can finish it.
      if (
        starting &&
        (displacement || !(await storage.exists(from))) &&
        (await matches(capture)) &&
        (displacement || to === null || !(await storage.exists(to)) || (await matches(to)))
      )
        restore = false;
      throw error;
    } finally {
      if (restore && (await storage.exists(capture))) {
        let restored = false;
        if (!(await storage.exists(from))) {
          if (direct) await storage.rename(capture, from);
          else restored = await copyIfAbsent(storage, capture, from);
        }
        if (
          captured &&
          (!displacement || restored) &&
          (!direct || (await storage.exists(capture))) &&
          (await storage.exists(from))
        ) {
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
