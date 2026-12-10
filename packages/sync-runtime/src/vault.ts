export { getAvailableConflictCopyPath } from "./host/conflict";
export * from "./host/vault-ports";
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
