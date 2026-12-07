import type { SyncVaultWriter } from "../vault/ports";
import { ensureParentDirectories } from "../vault/vault-writer";
import { wasmRuntime } from "../wasm/runtime";

export type ConflictFileWriter = Pick<SyncVaultWriter, "exists" | "mkdir" | "writeBinary">;

export async function writeConflictCopy(
  writer: ConflictFileWriter,
  path: string,
  bytes: Uint8Array,
  now = Date.now,
): Promise<string> {
  const conflictPath = await getAvailableConflictCopyPath(writer, path, now);
  await ensureParentDirectories(writer, conflictPath);
  await writer.writeBinary(conflictPath, bytes);
  return conflictPath;
}

/** Rust names the copy and claims it in `reservedPaths`. `exists` may claim it on disk. */
export async function getAvailableConflictCopyPath(
  writer: Pick<ConflictFileWriter, "exists">,
  path: string,
  now = Date.now,
  reservedPaths?: Set<string>,
): Promise<string> {
  return await wasmRuntime().availableConflictCopyPath(path, now(), candidate => writer.exists(candidate), reservedPaths);
}
