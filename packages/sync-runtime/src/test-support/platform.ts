import { wasmRuntime } from "../wasm";
import type { SyncRuntime } from "../bindings.js";
import { socketIO } from "../scheduler/connection";
import { stateStore } from "../state/coordination";
import { createSyncAccess } from "@synch/sync-transport/access";
import type { HttpRequestInput, HttpResponseLike } from "@synch/sync-transport/http";
import { DEFAULT_SYNC_FILE_RULES, DEFAULT_VAULT_CONFIG_SYNC_RULES } from "../rules/policy";
import { InMemorySyncDiagnostics } from "../diagnostics/in-memory";
import { createToken, TEST_VAULT_KEY } from "./fixtures/sync";
import { InMemoryVaultAdapter } from "./memory/in-memory-vault-adapter";
import type { SyncRuntimeDeps } from "../host/platform";

export const CONFIG_DIR = ".obsidian";

export function testPlatform(
  overrides: Partial<SyncRuntimeDeps> = {},
  vault = new InMemoryVaultAdapter(),
  httpHandler: (input: HttpRequestInput) => Promise<HttpResponseLike> = async () => {
    throw new Error("http mock is not configured");
  },
): SyncRuntimeDeps {
  return {
    vaultAdapter: vault,
    vaultConfigSource: { listFiles: () => vault.listFilesUnder(CONFIG_DIR) },
    changeSource: { start() {} },
    getConfigDir: () => CONFIG_DIR,
    ...createSyncAccess({
      httpClient: { request: httpHandler },
      getApiBaseUrl: overrides.getApiBaseUrl ?? (() => "http://127.0.0.1:8787"),
      getSyncToken: overrides.getSyncToken ?? (async () => createToken()),
      invalidateSyncToken: () => {},
    }),
    getRemoteVaultKey: () => TEST_VAULT_KEY,
    getSyncFileRules: () => DEFAULT_SYNC_FILE_RULES,
    getVaultConfigSyncRules: () => DEFAULT_VAULT_CONFIG_SYNC_RULES,
    shouldDeferSyncWork: () => false,
    hasActiveRemoteVaultSession: () => true,
    diagnostics: new InMemorySyncDiagnostics("test"),
    onSyncError: () => {},
    notifySyncConflict: () => {},
    notifyRollbackDetected: () => {},
    setSyncProgress: () => {},
    setSyncStatus: () => {},
    setStorageStatus: () => {},
    ...overrides,
  };
}

function unexpected(): never {
  throw new Error("Unexpected session operation");
}

type SessionIO = ConstructorParameters<typeof SyncRuntime>[1];

// Adapter tests use the ordinary Wasm constructor and store attachment.
// Only scheduler tests open sockets or need a reference back to the runtime.
export function testSessionRuntime(
  io: Partial<SessionIO> = {},
  app = testPlatform(),
  current: () => SyncRuntime = unexpected,
  client: Parameters<typeof socketIO>[2] = { openSession: unexpected },
): SyncRuntime {
  return new (wasmRuntime().SyncRuntime)(app, {
    ...socketIO(app, current, client),
    owners: stateStore,
    selection: () => undefined,
    rules: unexpected,
    begin: () => ({ report: async () => {}, finish: async () => {} }),
    scanning() {},
    prepareScan: unexpected,
    preparePush: unexpected,
    preparePull: unexpected,
    journal: () => undefined,
    changed: () => new Error("Unexpected rules change"),
    config: unexpected,
    history: unexpected,
    registerVaultEvents() {},
    async refreshSyncProgress() {},
    async release() {},
    ...io,
  });
}
