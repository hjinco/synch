import type { SyncVaultWriter } from "../vault/ports";
import { wasmRuntime } from "../wasm/runtime";

export type ConflictFileWriter = Pick<SyncVaultWriter, "exists" | "mkdir" | "writeBinary">;

/** Rust names the copy and claims it in `reservedPaths`. `exists` may claim it on disk. */
export async function getAvailableConflictCopyPath(
  writer: Pick<ConflictFileWriter, "exists">,
  path: string,
  now = Date.now,
  reservedPaths?: Set<string>,
): Promise<string> {
  return await wasmRuntime().availableConflictCopyPath(path, now(), candidate => writer.exists(candidate), reservedPaths);
}
