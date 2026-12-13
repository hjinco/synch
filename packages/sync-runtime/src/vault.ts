export { getAvailableConflictCopyPath } from "./host/conflict";
export * from "./host/vault-ports";
export { createScanYield } from "./host/local";
export { SyncStateChangedError } from "./errors";
export {
  assertWritableVaultPath,
  ensureParentDirectories,
  removeVaultPathIfExists,
  renameVaultPath,
  replaceVaultTextIfUnchanged,
  writeVaultBinary,
  writeVaultBinaryIfAbsent,
  writeVaultBytes,
} from "./wasm/bindings.js";
