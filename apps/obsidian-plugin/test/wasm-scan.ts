// Run pnpm build:wasm first. Use the plugin's actual filtering and Wasm engine,
// with resident store pages so database and filesystem latency stay out of the sample.
import { strict as assert } from "node:assert";
import { InMemorySyncDiagnostics } from "@synch/sync-runtime/diagnostics";
import {
  DEFAULT_SYNC_FILE_RULES,
  DEFAULT_VAULT_CONFIG_SYNC_RULES,
} from "@synch/sync-runtime/rules";
import type { EntryRecord, EntryScanFields } from "@synch/sync-runtime/store";
import {
  createEmptyEntryRecord,
  createSyncEngine,
  InMemorySyncStore,
} from "@synch/sync-runtime/testing";
import type { Plugin } from "obsidian";
import { ObsidianSyncVaultAdapter } from "../src/adapters/vault-adapter";

const files = Array.from({ length: 10_000 }, (_, i) => ({
  path: `Notes/${i % 30}/테스트 문서 ${i}.md`,
  stat: { size: 4096, mtime: 12.25 },
}));
const hash = "a".repeat(64);
const rows = files.map(({ path, stat }, i) => ({
  ...createEmptyEntryRecord(`id-${i}`),
  localKnown: true,
  localDeleted: false,
  localPath: path,
  localHash: hash,
  localBlobId: `blob-${i}`,
  localSize: stat.size,
  localMtime: stat.mtime,
  localUpdatedAt: stat.mtime,
  remoteKnown: true,
  remoteDeleted: false,
  remoteRevision: 1,
  remotePath: path,
  remoteHash: hash,
  remoteBlobId: `blob-${i}`,
  remoteUpdatedAt: stat.mtime,
}));

class ScanStore extends InMemorySyncStore {
  characters = 0;
  protected override async forEachEntryPage(visit: (page: EntryRecord[], total: number) => void) {
    for (let i = 0; i < rows.length; i += ScanStore.pageSize) {
      visit(rows.slice(i, i + ScanStore.pageSize), rows.length);
    }
  }

  override scanEntries(
    fields: EntryScanFields,
    visit: (json: string, total: number) => void,
    paired?: boolean,
  ) {
    return super.scanEntries(
      fields,
      (json, total) => {
        this.characters += json.length;
        visit(json, total);
      },
      paired,
    );
  }
}

function unexpected(): never {
  throw new Error("Expected a cached offline scan");
}

async function measure(excluded: number) {
  const rules = {
    ...DEFAULT_SYNC_FILE_RULES,
    excludedFolders: Array.from({ length: excluded }, (_, i) => `Excluded/Archive${i}`),
  };
  const plugin = {
    app: {
      loadLocalStorage: () => null,
      vault: {
        configDir: ".obsidian",
        getFiles: () => files,
        adapter: { stat: unexpected, readBinary: unexpected },
      },
    },
  } as unknown as Plugin;
  const store = new ScanStore();
  const engine = createSyncEngine({
    readDeployment: async () => "unknown",
    confirmDeployment: unexpected,
    vaultAdapter: new ObsidianSyncVaultAdapter(plugin, () => rules),
    vaultConfigSource: { listFiles: async () => [] },
    changeSource: { start() {} },
    immutableRuleSnapshots: true,
    getSyncFileRules: () => rules,
    getVaultConfigSyncRules: () => DEFAULT_VAULT_CONFIG_SYNC_RULES,
    getConfigDir: () => plugin.app.vault.configDir,
    getRemoteVaultKey: () => new Uint8Array(32),
    getApiBaseUrl: () => "https://offline.invalid",
    getSyncToken: unexpected,
    authorizedRequests: { request: unexpected },
    hasActiveRemoteVaultSession: () => true,
    shouldDeferSyncWork: () => false,
    diagnostics: new InMemorySyncDiagnostics("bench"),
    onSyncError: unexpected,
    notifySyncConflict: unexpected,
    notifyRollbackDetected: unexpected,
    setSyncProgress() {},
    setSyncStatus() {},
    setStorageStatus() {},
  });
  try {
    await engine.attachVault(store, "vault-1", { reconciled: true });
    const samples: number[] = [];
    for (let i = 0; i < 10; i++) {
      store.characters = 0;
      const start = performance.now();
      const result = await engine.reconcileOnce();
      const elapsed = performance.now() - start;
      assert.deepEqual(result, {
        filesScanned: files.length,
        filesQueuedForUpsert: 0,
        filesQueuedForDelete: 0,
      });
      assert(store.characters > 0);
      if (i >= 3) samples.push(elapsed);
    }
    samples.sort((a, b) => a - b);
    console.log({
      files: files.length,
      excluded,
      medianMs: samples[3],
      storeJsonCharacters: store.characters,
    });
  } finally {
    await engine.dispose();
  }
}

await measure(0);
await measure(50);
