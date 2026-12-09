import { vi } from "vitest";
import { createSyncAccess } from "@synch/sync-transport/access";
import type { HttpRequestInput, HttpResponseLike } from "@synch/sync-transport/http";
import { DEFAULT_SYNC_FILE_RULES } from "../../rules/policy";
import { DEFAULT_VAULT_CONFIG_SYNC_RULES } from "../../rules/policy";
import { InMemorySyncDiagnostics } from "../../diagnostics/in-memory";
import { createToken, TEST_VAULT_KEY } from "../../test-support/fixtures/sync";
import type { InMemoryVaultAdapter } from "../../test-support/memory/in-memory-vault-adapter";
import type { SyncChangeSource, SyncChangeSourceContext } from "../change-source";
import type { SyncRuntime } from "../../bindings.js";
import type { SyncRuntimeDeps } from "../contracts";
import { createSyncRuntime } from "../host";

export const CONFIG_DIR = ".obsidian";

class TestSyncChangeSource implements SyncChangeSource {
  private context: SyncChangeSourceContext | null = null;

  start(context: SyncChangeSourceContext): void {
    this.context = context;
  }

  requireContext(): SyncChangeSourceContext {
    if (!this.context) {
      throw new Error("change source was not started");
    }

    return this.context;
  }
}

interface TestRuntimeContext {
  syncRuntime: SyncRuntime;
  changeSource: TestSyncChangeSource;
  setHttpHandler: (handler: (input: HttpRequestInput) => Promise<HttpResponseLike>) => void;
}

export function createTestRuntime(
  vault: InMemoryVaultAdapter,
  overrides: Partial<SyncRuntimeDeps> = {},
): TestRuntimeContext {
  let httpHandler: (input: HttpRequestInput) => Promise<HttpResponseLike> = async () => {
    throw new Error("http mock is not configured");
  };
  const changeSource = new TestSyncChangeSource();
  const syncRuntime = createSyncRuntime({
    vaultAdapter: vault,
    vaultConfigSource: { listFiles: () => vault.listFilesUnder(CONFIG_DIR) },
    changeSource,
    getConfigDir: () => CONFIG_DIR,
    ...createSyncAccess({
      httpClient: { request: (input) => httpHandler(input) },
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
  });

  return {
    syncRuntime,
    changeSource,
    setHttpHandler: (handler) => {
      httpHandler = handler;
    },
  };
}
