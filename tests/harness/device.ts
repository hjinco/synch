import { createHash } from "node:crypto";
import { createSyncAccess } from "@synch/sync-transport/access";
import { DEFAULT_SYNC_FILE_RULES, DEFAULT_VAULT_CONFIG_SYNC_RULES, type SyncConflictPolicy } from "@synch/sync-runtime/rules";
import type { SyncStore } from "@synch/sync-runtime/store";
import type { SyncVaultAdapter } from "@synch/sync-runtime/vault";
import type { SyncChangeSourceContext, FileSyncEvent } from "@synch/sync-runtime";
import type { SnapshotEvent } from "@synch/sync-runtime/trace";
import { createSyncEngine, createTestSyncStore, InMemoryVaultAdapter, type SchedulerNotice, type SyncEngine, type SyncEngineDeps } from "@synch/sync-runtime/testing";
import type { TestVault } from "@synch/sync-testkit/account";
import { confirmDeployment, readDeployment } from "../../apps/obsidian-plugin/src/test-support/deployment-store";
import { DeviceNetwork } from "./network";

export const CONFIG_DIR = ".obsidian";

export class VaultDevice<V extends SyncVaultAdapter> {
  private configRules = { ...DEFAULT_VAULT_CONFIG_SYNC_RULES };
  private fileRules = { ...DEFAULT_SYNC_FILE_RULES };

  conflictPolicy: SyncConflictPolicy = "conflict-copy";
  readonly network = new DeviceNetwork();
  readonly fileEvents: FileSyncEvent[] = [];
  readonly snapshots: SnapshotEvent[] = [];
  readonly notices: SchedulerNotice[] = [];
  readonly starts: string[] = [];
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
      getConfigDir: () => CONFIG_DIR,
      getConflictPolicy: () => this.conflictPolicy,
      getSyncFileRules: () => this.fileRules, getVaultConfigSyncRules: () => this.configRules,
      shouldDeferSyncWork: () => false, hasActiveRemoteVaultSession: () => this.key !== null, isOffline: () => this.offline,
      onSyncError: error => { this.errors.push(error); },
      onFileSync: event => { this.fileEvents.push(event); },
      onSchedulerNotice: notice => { this.notices.push(notice); },
      onSyncStarted: source => { this.starts.push(source); },
      trace: {
        recording: true, onRecordingChange: () => () => {}, attachTrace: () => () => {},
        capture: () => ({ snapshot: event => { this.snapshots.push(event); }, issue() {} }),
      },
      notifySyncConflict: event => { this.conflicts.push(event); },
      notifyRollbackDetected: event => { this.errors.push(event); },
      setSyncProgress() {}, setSyncStatus() {}, setStorageStatus() {},
    });
  }

  async initialize(remote: TestVault) {
    this.localVaultId = await this.runtime.attachVault(this.store, remote.id);
    this.runtime.registerVaultEvents();
  }
  copySettingsFrom(device: VaultDevice<V>) {
    this.configRules = { ...device.configRules };
    this.fileRules = { ...device.fileRules };
    this.conflictPolicy = device.conflictPolicy;
    this.offline = device.offline;
  }
  updateConfigRules(changes: Partial<typeof this.configRules>) {
    this.configRules = { ...this.configRules, ...changes };
    this.runtime.invalidateDeviceFileRules();
  }
  updateFileRules(changes: Partial<typeof this.fileRules>) {
    this.fileRules = { ...this.fileRules, ...changes };
    this.runtime.invalidateDeviceFileRules();
  }
  async connect() { await this.runtime.startTransfers(); }
  async disconnect() {
    await this.runtime.drain();
    this.runtime.stopTransfers();
  }
  async sync() {
    await this.runtime.transferNow();
    await this.runtime.drain();
    if (this.errors.length) throw new AggregateError(this.errors, `${this.name}: sync failed`);
  }
  change(event: Parameters<SyncChangeSourceContext["handleLocalChange"]>[0]) {
    return this.events.handleLocalChange(event);
  }
  private async changedFile(path: string) {
    const currentStat = async () => await this.vault.statFile?.(path) ?? null;
    return { stat: await currentStat() ?? undefined, currentStat, readBytes: () => this.vault.readBytes(path) };
  }
  async write(path: string, content: string | Uint8Array) {
    const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
    const operation = await this.vault.exists(path) ? "modify" : "create";
    await this.vault.writeBinary(path, bytes);
    await this.change({ operation, path, file: await this.changedFile(path) });
  }
  async rename(from: string, to: string) {
    await this.vault.rename(from, to);
    await this.change({
      operation: "rename", oldPath: from, path: to, fromIncluded: true, file: await this.changedFile(to),
    });
  }
  async remove(path: string) {
    await this.vault.remove(path);
    await this.change({ operation: "delete", path });
  }
  async readFiles() {
    const files = await this.vault.listFiles();
    files.sort((a, b) => a.path.localeCompare(b.path));
    return new Map(await Promise.all(files.map(async file => [file.path, Buffer.from(await file.readBytes())] as const)));
  }
  async snapshot() {
    return Object.fromEntries([...(await this.readFiles())].map(([path, bytes]) => [path, bytes.toString("base64")]));
  }
  async debug() {
    return { device: this.name, files: await this.snapshot(), connection: await this.store.readSyncConnection(),
      pending: await this.store.listDirtyEntries(100), errors: this.errors.map(String), notices: this.notices, starts: this.starts };
  }
  async close() {
    // Disposal can wait for an HTTP request that the test has paused.
    if (this.network.controls.waiting) this.network.close();
    try { await this.runtime.dispose(); } finally { this.network.close(); await this.store.close(); }
  }
}

class MemoryVault extends InMemoryVaultAdapter {
  readonly blockReader = "snapshot";
  readonly blockWrites = { create: true, replaceText: true, replaceBinary: true, rename: true, remove: true };

  async statFile(path: string) {
    return (await this.listFiles()).find(file => file.path === path) ?? null;
  }

  async writeBytesIfAbsent(path: string, bytes: Uint8Array) {
    if (await this.exists(path)) return false;
    await this.writeBinary(path, bytes);
    return true;
  }

  canCompareTextForWrite() { return true; }

  async writeTextIfUnchanged(path: string, expected: string | Uint8Array, replacement: string) {
    const bytes = typeof expected === "string" ? Buffer.from(expected) : expected;
    if (!Buffer.from(await this.readBytes(path)).equals(bytes)) return false;
    await this.writeText(path, replacement);
    return true;
  }

  async replaceBinaryIfUnchanged(path: string, expected: string, bytes: Uint8Array, _operation: string, limit: number) {
    const current = await this.readBytes(path);
    if (current.length > limit || createHash("sha256").update(current).digest("hex") !== expected) return false;
    await this.writeBinary(path, bytes);
    return true;
  }

  async moveVerifiedFile(from: string, to: string | null, hash: string, limit: number) {
    if (to && await this.exists(to)) return false;
    if (await this.getFileSize(from) > limit || createHash("sha256").update(await this.readBytes(from)).digest("hex") !== hash) return false;
    if (to) await this.rename(from, to);
    else await this.remove(from);
    return true;
  }
}

export class Device extends VaultDevice<InMemoryVaultAdapter> {
  constructor(
    name: string, baseUrl: string, remote: TestVault, key: Uint8Array,
    vault: InMemoryVaultAdapter = new MemoryVault(), store?: SyncStore,
    contentRuntime?: SyncEngineDeps["contentRuntime"],
  ) {
    super(name, baseUrl, remote, key, vault, store, contentRuntime);
  }
}
