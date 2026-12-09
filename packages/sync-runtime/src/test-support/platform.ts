import { vaultPlatform, type VaultPlatform } from "../host/vault";
import { SyncEventGate } from "../vault/event-gate";
import { createTestContentRuntime } from "./fixtures/content-runtime";
import { localStateErrors } from "../errors";
import type { SyncStore } from "../store/ports";
import { runtimeBudget } from "../content/content-runtime";
import { SyncRuntime } from "../bindings.js";
import { socketIO } from "../scheduler/connection";
import { createSyncAccess } from "@synch/sync-transport/access";
import type { HttpRequestInput, HttpResponseLike } from "@synch/sync-transport/http";
import { DEFAULT_SYNC_FILE_RULES, DEFAULT_VAULT_CONFIG_SYNC_RULES } from "../rules/policy";
import { InMemorySyncDiagnostics } from "../diagnostics/in-memory";
import { createToken, TEST_VAULT_KEY } from "./fixtures/sync";
import { InMemoryVaultAdapter } from "./memory/in-memory-vault-adapter";
import type { SyncChangeSourceContext, SyncRuntimeDeps } from "../host/platform";
import { DeviceFileRulesChangedError } from "../rules/device-file-rules-version";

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

export type RuntimeHost = ConstructorParameters<typeof SyncRuntime>[0];

export function attachTestStore(runtime: SyncRuntime, store: SyncStore | null) {
  if (!store) throw new Error("Sync store is not initialized.");
  runtime.setStore(store);
}

export type TestVault = Partial<Omit<VaultPlatform, "blobs">> & {
  blobs?: Partial<VaultPlatform["blobs"]>;
};

type TestHost = Partial<Omit<RuntimeHost, "vault">> & Pick<SyncRuntimeDeps, "contentRuntime"> & {
  vault?: TestVault;
};

export function testSessionRuntime(
  { contentRuntime, vault, ...io }: TestHost = {},
  app = testPlatform(),
  client: Parameters<typeof socketIO>[1] = { openSession: unexpected },
): SyncRuntime {
  const socket = socketIO(app, client);
  const content = contentRuntime ?? app.contentRuntime ?? createTestContentRuntime();
  const platform = vaultPlatform(app, content, new SyncEventGate());
  const blobs = vault?.blobs;
  const runtime: SyncRuntime = new SyncRuntime({
    app,
    ...localStateErrors,
    ...socket,
    timer(kind, delay, fire) {
      // Pull fixtures leave local edits queued for inspection. Only arm uploads
      // when the scripted session provides a push host.
      if (kind === "push" && !blobs?.uploadBlob) return;
      socket.timer(kind, delay, fire);
    },
    rules: io.rules ?? testSelection().rules,
    scanning() {},
    vault: {
      ...platform, ...vault,
      blobs: blobs ? {
        uploadBlob: (...args) => blobs.uploadBlob ? blobs.uploadBlob(...args) : unexpected(),
        downloadBlob: (...args) => blobs.downloadBlob ? blobs.downloadBlob(...args) : unexpected(),
      } : platform.blobs,
    },
    changed: () => new DeviceFileRulesChangedError(),
    registerVaultEvents() {},
    async release() {},
    ...io,
  }, app.maxBytesInFlight, content[runtimeBudget]);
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
