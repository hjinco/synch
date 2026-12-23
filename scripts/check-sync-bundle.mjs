import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { wasmBase64 } from "../packages/sync-runtime/src/wasm/bindings.js";
import { wasmBase64 as vault } from "../packages/vault-crypto/src/wasm/vault-bindings.js";

// Review API additions here even if the bundler removes the JS wrapper.
const production = [
  "availableConflictCopyPath",
  "blobError",
  "blobPath",
  "countEntryProgress",
  "filterSyncPaths",
  "findConflictPaths",
  "formatDiagnosticError",
  "formatDiagnosticEvent",
  "formatDiagnosticText",
  "getConflictOriginalPath",
  "isForbiddenVaultPath",
  "isImagePath",
  "isManagedSyncHost",
  "isPortableVaultPath",
  "isReservedSyncPath",
  "isServerPause",
  "isSyncableVaultPath",
  "matchExcludedPatterns",
  "memoryBudget",
  "normalizeSyncConflictPolicy",
  "normalizeSyncFileRules",
  "normalizeVaultConfigSyncRules",
  "normalizeVaultPath",
  "queryEntries",
  "runEntryOp",
  "serverUpgradeDeadline",
  "shouldSyncPath",
  "shouldSyncVaultConfigFolder",
  "shouldSyncVaultConfigPath",
  "socketDefaults",
  "socketUrl",
  "syncPercent",
  "validateGlobPattern",
  "vaultPathAliasKey",
  "sharedbudget_dispose",
  "sharedbudget_resourceLimits",
  "sharedbudget_new",
  ...[
    "attachVault",
    "clearPresence",
    "closeStore",
    "detachLocalVaultFromServer",
    "disposeSession",
    "drain",
    "getPresenceEntryIds",
    "getPresencePath",
    "hasInFlightSyncWork",
    "hasStore",
    "listBlockedSyncFiles",
    "listDeletedEntries",
    "listEntryVersionsForPath",
    "new",
    "previewDeletedEntry",
    "previewEntryVersionForPath",
    "purgeDeletedEntries",
    "readLocalVaultId",
    "reconcileAfterFileRuleChange",
    "registerVaultEvents",
    "restoreDeletedEntries",
    "restoreEntryVersionForPath",
    "resumeScheduledSync",
    "setPresenceWatch",
    "setStorageStatusWatching",
    "startScheduledSync",
    "stopSession",
    "syncFiles",
    "updateDeviceFileRules",
    "updatePresence",
  ].map((name) => "syncruntime_" + name),
];

assert(
  wasmBase64.split("\n").every((line) => line.length <= 4096),
  "Sync Wasm Base64 line exceeds 4096 characters",
);
const wasm = new WebAssembly.Module(Buffer.from(wasmBase64, "base64"));
const glue =
  /^(?:__wbg_(?:syncruntime|sharedbudget)_free$|__wbindgen_|__externref_|wasm_bindgen_[a-f0-9]+___convert__closures_____invoke_)/;
const api = WebAssembly.Module.exports(wasm)
  .filter((item) => item.kind === "function" && !glue.test(item.name))
  .map((item) => item.name);
assert.deepEqual(api.sort(), production.sort(), "Unexpected sync Wasm API");

const paths = process.argv.slice(2);
assert(paths.length, "Pass at least one built application bundle");
for (const path of paths) {
  const bundle = readFileSync(path, "utf8");
  assert(bundle.includes(wasmBase64), path + " is missing the production sync module");
  assert(bundle.includes(vault), path + " is missing the production vault module");
  // All embedded modules start with the Base64-encoded Wasm magic and version.
  // Reject extra modules even on a release checkout without generated test files.
  const remaining = bundle.replace(wasmBase64, "").replace(vault, "");
  assert(!remaining.includes("AGFzbQEAAA"), path + " contains an extra Wasm module");
  console.log("Verified production sync module in " + path);
}
