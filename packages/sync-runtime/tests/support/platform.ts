import type { SyncEngineDeps } from "@synch/sync-runtime/testing";
import type { VaultPlatform } from "../../src/host/vault";
import { createTestContentRuntime } from "./fixtures/content-runtime";
import { createRuntimeHost } from "../../src/host/index";
import type { SyncStore } from "@synch/sync-runtime/store";
import { testBudget } from "./runtime";
import { SyncRuntime } from "../wasm/bindings.js";
import type { SessionClient } from "../../src/host/connection";
import { createSyncAccess } from "@synch/sync-transport/access";
import type { HttpRequestInput, HttpResponseLike } from "@synch/sync-transport/http";
import { DEFAULT_SYNC_FILE_RULES, DEFAULT_VAULT_CONFIG_SYNC_RULES } from "@synch/sync-runtime/rules";
import { createToken, TEST_VAULT_KEY } from "./fixtures/sync";
import { InMemoryVaultAdapter } from "./memory/in-memory-vault-adapter";
import type { SyncChangeSourceContext, SyncRuntimeDeps } from "@synch/sync-runtime";

export const CONFIG_DIR = ".obsidian";

export interface TestSelection {
  fileRules?: Partial<typeof DEFAULT_SYNC_FILE_RULES>;
  vaultConfigRules?: Partial<typeof DEFAULT_VAULT_CONFIG_SYNC_RULES>;
  resolvePath?: (path: string) => Promise<string>;
}

export function testSelection(
  deps: TestSelection = {},
  lookup?: (path: string) => Promise<{ path: string } | null>,
) {
  return {
    rules: () => JSON.stringify({
      configDir: CONFIG_DIR,
      fileRules: { ...DEFAULT_SYNC_FILE_RULES, includeOtherFiles: true, ...deps.fileRules },
      vaultConfigRules: { ...DEFAULT_VAULT_CONFIG_SYNC_RULES, ...deps.vaultConfigRules },
    }),
    resolvePath: deps.resolvePath ?? (lookup && (async (path: string) => (await lookup(path))?.path ?? path)),
  };
}

export function testPlatform(
  overrides: Partial<SyncEngineDeps> = {},
  vault = new InMemoryVaultAdapter(),
  httpHandler: (input: HttpRequestInput) => Promise<HttpResponseLike> = async () => {
    throw new Error("http mock is not configured");
  },
): SyncEngineDeps {
  const deployments = new Map<string, "v2" | "v3">();
  return {
    async readDeployment(base) { return deployments.get(base) ?? "unknown"; },
    async confirmDeployment(base, observed) {
      if (deployments.get(base) === "v3") return "v3";
      deployments.set(base, observed);
      return observed;
    },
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
    onSyncError: () => {},
    notifySyncConflict: () => {},
    notifyRollbackDetected: () => {},
    setSyncProgress: () => {},
    setSyncStatus: () => {},
    setStorageStatus: () => {},
    ...overrides,
  };
}

export function testRuntimeDeps(): SyncRuntimeDeps {
  const {
    getApiBaseUrl, getSyncToken, authorizedRequests,
    readDeployment, confirmDeployment,
    vaultAdapter, vaultConfigSource, changeSource, getConfigDir,
    getRemoteVaultKey, hasActiveRemoteVaultSession,
    getSyncFileRules, getVaultConfigSyncRules,
    onSyncError, notifySyncConflict, notifyRollbackDetected, setSyncProgress, setSyncStatus, setStorageStatus,
  } = testPlatform();
  return {
    access: { getApiBaseUrl, getSyncToken, authorizedRequests },
    connection: { readDeployment, confirmDeployment },
    vault: { vaultAdapter, vaultConfigSource, changeSource, getConfigDir },
    session: { getRemoteVaultKey, hasActiveRemoteVaultSession, getSyncIntervalMs: () => 0, canSync: () => true },
    rules: { getSyncFileRules, getVaultConfigSyncRules },
    events: { onSyncError, notifySyncConflict, notifyRollbackDetected, setSyncProgress, setSyncStatus, setStorageStatus },
  };
}

function unexpected(): never {
  throw new Error("Unexpected session operation");
}

export type RuntimeHost = ConstructorParameters<typeof SyncRuntime>[0];

export async function attachTestStore(runtime: Pick<SyncRuntime, "attachVault">, store: SyncStore | null) {
  if (!store) throw new Error("Sync store is not initialized.");
  const remote = (await store.readSyncConnection())?.remoteVaultId ?? "vault-1";
  // Pipeline fixtures seed the reconciled index directly. Scanning their
  // partial vault adapters would turn omitted fixture files into deletions.
  await runtime.attachVault(store, remote, { reconciled: true });
}

export type TestVault = Partial<Omit<VaultPlatform, "blobs">> & {
  blobs?: Partial<VaultPlatform["blobs"]>;
  probeTransfer?(path: string, sizeBytes?: number): {
    resized(bytes: number): void;
    stage(name: string, status: "started" | "completed" | "failed"): void;
  };
};

type TestHost = Partial<Omit<RuntimeHost, "vault">> & Pick<SyncEngineDeps, "contentRuntime"> & {
  vault?: TestVault;
};

export function testSessionRuntime(
  { contentRuntime, vault, ...io }: TestHost = {},
  // The whole-file pipeline fixtures share a durable v2 store across Wasm instances.
  app = testPlatform({ readDeployment: async () => "v2" }),
  client: SessionClient = { openSession: unexpected },
): SyncRuntime {
  const content = contentRuntime ?? app.contentRuntime ?? createTestContentRuntime();
  const host = createRuntimeHost(app, content, client, async () => {});
  const blobs = vault?.blobs;
  const runtime = new SyncRuntime({
    ...host,
    // Tests opt into path lookup and watcher callbacks explicitly.
    resolvePath: undefined,
    rules: testSelection().rules,
    scanning() {},
    vault: {
      ...host.vault, ...vault,
      blobs: blobs ? {
        transferV3: (...args) => blobs.transferV3 ? blobs.transferV3(...args) : unexpected(),
        uploadBlob: (...args) => blobs.uploadBlob ? blobs.uploadBlob(...args) : unexpected(),
        downloadBlob: (...args) => blobs.downloadBlob ? blobs.downloadBlob(...args) : unexpected(),
      } : host.vault.blobs,
    },
    registerVaultEvents() {},
    ...io,
  }, testBudget(content));
  return runtime;
}

export function testEventRuntime(host: TestHost) {
  let handleLocalChange: SyncChangeSourceContext["handleLocalChange"] | undefined;
  const ops = testSessionRuntime({
    ...host,
    registerVaultEvents(handle) { handleLocalChange = handle; },
  });
  ops.registerVaultEvents();
  if (!handleLocalChange) throw new Error("Vault events were not registered.");
  return { ops, handleLocalChange };
}
