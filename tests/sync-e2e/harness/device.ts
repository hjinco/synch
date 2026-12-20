import { createSyncAccess } from "@synch/sync-transport/access";
import { DEFAULT_SYNC_FILE_RULES, DEFAULT_VAULT_CONFIG_SYNC_RULES, type SyncConflictPolicy } from "@synch/sync-runtime/rules";
import type { SyncStore } from "@synch/sync-runtime/store";
import type { SyncVaultAdapter } from "@synch/sync-runtime/vault";
import type { SyncChangeSourceContext } from "@synch/sync-runtime";
import { InMemorySyncDiagnostics } from "@synch/sync-runtime/diagnostics";
import { createSyncEngine, createTestSyncStore, InMemoryVaultAdapter, type SyncEngine, type SyncEngineDeps } from "@synch/sync-runtime/testing";
import type { TestVault } from "@synch/sync-testkit/account";
import { confirmDeployment, readDeployment } from "../../../apps/obsidian-plugin/src/test-support/deployment-store";
import { DeviceNetwork } from "./network";

export class VaultDevice<V extends SyncVaultAdapter> {
  private configRules = { ...DEFAULT_VAULT_CONFIG_SYNC_RULES };
  private fileRules = { ...DEFAULT_SYNC_FILE_RULES };

  conflictPolicy: SyncConflictPolicy = "conflict-copy";
  readonly network = new DeviceNetwork();
  readonly diagnostics = new InMemorySyncDiagnostics("sync-e2e");
  readonly errors: unknown[] = [];
  readonly conflicts: Parameters<SyncEngineDeps["notifySyncConflict"]>[0][] = [];
  readonly runtime: SyncEngine;
  offline = false;
  key: Uint8Array | null;
  private events!: SyncChangeSourceContext;
  private localVaultId = "";

  constructor(
    readonly name: string, baseUrl: string, remote: TestVault, key: Uint8Array,
    readonly vault: V,
    readonly store: SyncStore = createTestSyncStore(undefined, null),
    contentRuntime?: SyncEngineDeps["contentRuntime"],
    configSource?: (rules: () => typeof DEFAULT_VAULT_CONFIG_SYNC_RULES) => SyncEngineDeps["vaultConfigSource"],
  ) {
    this.key = key;
    this.runtime = createSyncEngine({
      clientInfo: { type: "obsidian-plugin", version: "0.8.0" },
      confirmDeployment,
      readDeployment,
      contentRuntime, vaultAdapter: this.vault, vaultConfigSource: configSource?.(() => this.configRules) ?? { listFiles: async () => [] },
      changeSource: { start: context => { this.events = context; } },
      createWebSocket: this.network.createWebSocket,
      ...createSyncAccess({
        httpClient: this.network.httpClient,
        getApiBaseUrl: () => baseUrl,
        getSyncToken: () => remote.token(this.localVaultId),
        invalidateSyncToken() {},
      }),
      getRemoteVaultKey: () => {
        if (!this.key) throw new Error("Vault session is not loaded.");
        return this.key;
      },
      getConfigDir: () => ".obsidian",
      getConflictPolicy: () => this.conflictPolicy,
      getSyncFileRules: () => this.fileRules, getVaultConfigSyncRules: () => this.configRules,
      shouldDeferSyncWork: () => false, hasActiveRemoteVaultSession: () => this.key !== null, isOffline: () => this.offline,
      diagnostics: this.diagnostics, onSyncError: error => { this.errors.push(error); },
      notifySyncConflict: event => { this.conflicts.push(event); },
      notifyRollbackDetected: event => { this.errors.push(event); },
      setSyncProgress() {}, setSyncStatus() {}, setStorageStatus() {},
    });
  }

  async initialize(remote: TestVault) {
    this.localVaultId = await this.runtime.attachVault(this.store, remote.id);
    this.runtime.registerVaultEvents();
  }
  updateConfigRules(changes: Partial<typeof this.configRules>) {
    this.configRules = { ...this.configRules, ...changes };
    this.runtime.invalidateDeviceFileRules();
  }
  updateFileRules(changes: Partial<typeof this.fileRules>) {
    this.fileRules = { ...this.fileRules, ...changes };
    this.runtime.invalidateDeviceFileRules();
  }
  async connect() { await this.runtime.startAutoSync(); }
  async disconnect() {
    await this.runtime.drain();
    this.runtime.stopAutoSync();
  }
  async sync() {
    await this.runtime.syncNow();
    await this.runtime.drain();
    if (this.errors.length) throw new AggregateError(this.errors, `${this.name}: sync failed`);
  }
  change(event: Parameters<SyncChangeSourceContext["handleLocalChange"]>[0]) {
    return this.events.handleLocalChange(event);
  }
  async write(path: string, content: string | Uint8Array) {
    const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
    await this.vault.writeBinary(path, bytes);
    await this.change({ operation: "modify", path, file: { readBytes: () => this.vault.readBytes(path) } });
  }
  async rename(from: string, to: string) {
    await this.vault.rename(from, to);
    await this.change({
      operation: "rename", oldPath: from, path: to, fromIncluded: true, file: { readBytes: () => this.vault.readBytes(to) },
    });
  }
  async remove(path: string) {
    await this.vault.remove(path);
    await this.change({ operation: "delete", path });
  }
  async snapshot() {
    const files = await this.vault.listFiles();
    return Object.fromEntries(await Promise.all(files.sort((a, b) => a.path.localeCompare(b.path)).map(async file => [file.path, Buffer.from(await file.readBytes()).toString("base64")])));
  }
  async debug() {
    return { device: this.name, files: await this.snapshot(), connection: await this.store.readSyncConnection(),
      pending: await this.store.listDirtyEntries(100), errors: this.errors.map(String), diagnostics: this.diagnostics.getSnapshot() };
  }
  async close() {
    try { await this.runtime.dispose(); } finally { this.network.close(); await this.store.close(); }
  }
}

export class Device extends VaultDevice<InMemoryVaultAdapter> {
  constructor(
    name: string, baseUrl: string, remote: TestVault, key: Uint8Array,
    vault = new InMemoryVaultAdapter(), store?: SyncStore,
    contentRuntime?: SyncEngineDeps["contentRuntime"],
  ) {
    super(name, baseUrl, remote, key, vault, store, contentRuntime);
  }
}
