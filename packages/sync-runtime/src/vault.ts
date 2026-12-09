export * from "./vault/ports";
export {
  assertWritableVaultPath,
  ensureParentDirectories,
  removeVaultPathIfExists,
  renameVaultPath,
  replaceVaultTextIfUnchanged,
  writeVaultBinary,
  writeVaultBinaryIfAbsent,
  writeVaultBytes,
} from "./bindings.js";
