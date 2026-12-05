import { SyncEngine } from "@synch/sync-engine";
import {
  DEFAULT_SYNC_FILE_RULES,
  DEFAULT_VAULT_CONFIG_SYNC_RULES,
} from "@synch/sync-engine/rules";
import { describe, expect } from "vitest";
import { it } from "../../../../test-support/memory/store-test";
import { queueMutation, syncedEntry, testFile } from "../../../../test-support/fixtures/sync";
import { createReconcileService, scanFiles } from "./helpers";

describe("SyncLocalReconcileService cleanup", () => {
  it("cancels a pending config delete when config sync is disabled and keeps the remote baseline", async ({ store }) => {
    const path = ".obsidian/app.json";
    const entry = syncedEntry({ ...testFile("config", path), revision: 3, hash: "original" });
    await store.upsertEntry(entry);
    const rules = {
      configDir: ".obsidian",
      fileRules: DEFAULT_SYNC_FILE_RULES,
      vaultConfigRules: { ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled: true },
    };
    const engine = new SyncEngine({ rules });
    const service = createReconcileService(store, {
      engine,
      scanner: scanFiles(),
      shouldSyncPath: path => engine.selectPath(path, false).included,
      isDeviceFileExcluded: path => engine.selectPath(path, false).excludedByDevice,
    });
    expect((await service.reconcileOnce()).filesQueuedForDelete).toBe(1);
    engine.updateRules({ ...rules, vaultConfigRules: { ...rules.vaultConfigRules, enabled: false } });
    await service.reconcileOnce();
    expect(await store.listDirtyEntries()).toEqual([]);
    expect(await store.getRemoteStateById(entry.entryId)).toMatchObject({ path, revision: 3, hash: "original" });
    expect(await store.getLocalStateById(entry.entryId)).toMatchObject({ path: null, deleted: true });
  });

  it("drops unsynced files that disappeared before they were ever pushed", async ({ store }) => {
    await store.upsertEntry(
      syncedEntry({
        entryId: "entry-unsynced",
        path: "Folder/draft.md",
        revision: 0,
        blobId: "blob-draft",
        hash: "hash-1",
      }),
    );
    await queueMutation(store, {
      mutationId: "mutation-unsynced",
      entryId: "entry-unsynced",
      blobId: "blob-draft",
      hash: "hash-1",
      path: "Folder/draft.md",
    });

    const service = createReconcileService(store, { scanner: scanFiles() });

    const result = await service.reconcileOnce();

    expect(result).toEqual({ filesScanned: 0, filesQueuedForUpsert: 0, filesQueuedForDelete: 0 });
    expect(await store.getEntryById("entry-unsynced")).toBeNull();
    expect(await store.listDirtyEntries()).toEqual([]);
  });

  it("drops pending mutations for paths that are no longer syncable", async ({ store }) => {
    await store.upsertEntry(
      syncedEntry({
        entryId: "entry-local-only",
        path: "Assets/raw.bin",
        revision: 0,
        blobId: "blob-local",
        hash: "blob-local",
      }),
    );
    await queueMutation(store, {
      mutationId: "mutation-local-only",
      entryId: "entry-local-only",
      blobId: "blob-local",
      hash: "blob-local",
      path: "Assets/raw.bin",
    });
    await store.upsertEntry(
      syncedEntry({
        ...testFile("remote", "Assets/remote.bin"),
        revision: 5,
        hash: "blob-remote",
        updatedAt: 2,
      }),
    );
    await queueMutation(store, {
      ...testFile("remote", "Assets/remote.bin"),
      mutationId: "mutation-remote",
      baseRevision: 5,
      hash: "blob-remote",
      createdAt: 2,
    });

    const service = createReconcileService(store, {
      shouldSyncPath: (path) => path !== "Assets/raw.bin" && path !== "Assets/remote.bin",
      scanner: scanFiles(),
    });

    const result = await service.reconcileOnce();

    expect(result).toEqual({ filesScanned: 0, filesQueuedForUpsert: 0, filesQueuedForDelete: 0 });
    expect(await store.getEntryById("entry-local-only")).toBeNull();
    expect(await store.getEntryById("entry-remote")).toEqual({
      entryId: "entry-remote",
      path: "Assets/remote.bin",
      revision: 5,
      blobId: "blob-remote",
      hash: "blob-remote",
      deleted: false,
      updatedAt: 2,
      localMtime: null,
      localSize: null,
    });
    expect(await store.listDirtyEntries()).toEqual([]);
  });
});
