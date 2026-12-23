import type { SyncVaultAccess } from "./vault-ports";
import { availableConflictCopyPath } from "../wasm/bindings.js";

export type ConflictFileWriter = Pick<
  SyncVaultAccess,
  "exists" | "mkdir" | "writeBinary" | "isProtectedVaultPath" | "writeBytesIfAbsent"
>;

/** Rust names the copy and claims it in `reservedPaths`. `exists` may claim it on disk. */
export async function getAvailableConflictCopyPath(
  writer: Pick<ConflictFileWriter, "exists">,
  path: string,
  now = Date.now,
  reservedPaths?: Set<string>,
): Promise<string> {
  return await availableConflictCopyPath(
    path,
    now(),
    (candidate) => writer.exists(candidate),
    reservedPaths,
  );
}
