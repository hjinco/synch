import { vi } from "vitest";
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
      invalidateSyncToken: vi.fn(),
    }),
    getRemoteVaultKey: () => TEST_VAULT_KEY,
    getSyncFileRules: () => DEFAULT_SYNC_FILE_RULES,
    getVaultConfigSyncRules: () => DEFAULT_VAULT_CONFIG_SYNC_RULES,
    shouldDeferSyncWork: () => false,
    hasActiveRemoteVaultSession: () => true,
    diagnostics: new InMemorySyncDiagnostics("test"),
    onSyncError: vi.fn(),
    notifySyncConflict: vi.fn(),
    notifyRollbackDetected: vi.fn(),
    setSyncProgress: vi.fn(),
    setSyncStatus: vi.fn(),
    setStorageStatus: vi.fn(),
    ...overrides,
  };
}
