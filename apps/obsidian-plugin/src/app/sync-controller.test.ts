import { TFile } from "obsidian";
import { ApiRequestError } from "@synch/sync-client/http";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { SyncTokenResponse } from "@synch/sync-client/remote";
import { DEFAULT_SYNC_FILE_RULES, DEFAULT_VAULT_CONFIG_SYNC_RULES, encryptSyncBlob, hashBytes, type SyncFileRules } from "@synch/sync-client/core";
import { InMemoryVaultAdapter } from "@synch/sync-client/testing";
import { createDexieSyncStore } from "../adapters/dexie-store";
import { ObsidianSyncVaultAdapter } from "../adapters/vault-adapter";
import { ObsidianVaultConfigSource } from "../adapters/vault-config-source";

import { createTestPlugin } from "../test-support/test-plugin";
import { t } from "../i18n";
import { SyncController } from "./sync-controller";
import { SyncEngine } from "@synch/sync-client/engine";
import { InMemorySyncDiagnostics } from "@synch/sync-client/diagnostics";

describe("SyncController", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each(["startup", "reload", "read retry", "deleted destination", "reused source"] as const)(
    "preserves the synced entry ID after a rename and edit during %s",
    async (scenario) => {
      const plugin = createTestPlugin();
      const vault = plugin.app.vault;
      const file = Object.assign(new TFile(), { path: "original.md", stat: { size: 4, mtime: 1, ctime: 1 } });
      const callbacks = new Map<string, (file: TFile, oldPath?: string) => void>();
      Object.assign(plugin, { registerEvent: vi.fn() });
      Object.assign(vault, {
        on: (name: string, callback: (file: TFile, oldPath?: string) => void) => callbacks.set(name, callback),
        getFiles: () => [file],
        getAbstractFileByPath: (path: string) => path === file.path ? file : null,
        readBinary: (current: TFile) => vault.adapter.readBinary(current.path),
      });
      const deps = createDeps({ plugin });
      let controller = new SyncController(deps);
      let connection = new AbortController();
      const store = await createDexieSyncStore(plugin);
      try {
        await vault.adapter.write(file.path, "seed");
        const base = new Uint8Array(await vault.readBinary(file));
        const baseHash = await hashBytes(base);
        await store.putBlob({
          blobId: "old-blob", hash: baseHash, cachedAt: 1,
          encryptedBytes: await encryptSyncBlob(deps.getRemoteVaultKey(), base, { blobId: "old-blob" }),
        });
        await store.upsertEntry({
          entryId: "synced-note", path: file.path, revision: 3, blobId: "old-blob",
          hash: baseHash,
          deleted: false, updatedAt: 1, localMtime: 1, localSize: 4,
        });
        controller.registerVaultEvents();

        const rename = async (nextPath: string) => {
          const oldPath = file.path;
          await vault.adapter.rename(oldPath, nextPath);
          file.path = nextPath;
          callbacks.get("rename")?.(file, oldPath);
        };
        if (scenario === "deleted destination") {
          const replaced = Object.assign(new TFile(), { path: "final.md", stat: file.stat });
          await store.upsertEntry({
            entryId: "removed-note", path: replaced.path, revision: 5, blobId: "old-blob", hash: baseHash,
            deleted: false, updatedAt: 1, localMtime: 1, localSize: 4,
          });
          callbacks.get("delete")?.(replaced);
        }
        await rename("temporary.md");
        if (scenario === "reused source") {
          const scratch = Object.assign(new TFile(), { path: "original.md", stat: file.stat });
          await vault.adapter.write(scratch.path, "scratch");
          callbacks.get("create")?.(scratch);
          await vault.adapter.remove(scratch.path);
          callbacks.get("delete")?.(scratch);
        }
        await controller.initializeStore("vault-1", connection.signal);
        await rename("final.md");
        await vault.adapter.write(file.path, "edited");
        Object.assign(file.stat, { size: 6, mtime: 2 });
        callbacks.get("modify")?.(file);
        expect(await store.listDirtyEntries()).toEqual([]);

        if (scenario === "reload") {
          connection.abort();
          controller.suspendVaultEvents();
          await controller.stop();
          controller = new SyncController(deps);
          connection = new AbortController();
          controller.registerVaultEvents();
          await controller.initializeStore("vault-1", connection.signal);
        }
        if (scenario === "read retry") {
          vi.spyOn(vault, "readBinary").mockRejectedValueOnce(new Error("Temporary read failure"));
          await expect(controller.activateVaultEvents(connection.signal)).rejects.toThrow("Temporary read failure");
          expect(await store.listDirtyEntries()).toEqual([]);
        }
        await controller.activateVaultEvents(connection.signal);
        expect(deps.notifyError).not.toHaveBeenCalled();
        expect(await store.getEntryByPath(file.path)).toMatchObject({ entryId: "synced-note" });
        await controller.syncNow();

        const hash = await hashBytes(new Uint8Array(await vault.readBinary(file)));
        expect(await store.getEntryByPath(file.path)).toMatchObject({ entryId: "synced-note", hash });
        const dirty = await store.listDirtyEntries();
        expect(dirty).toHaveLength(scenario === "deleted destination" ? 2 : 1);
        expect(dirty).toContainEqual(expect.objectContaining({ entryId: "synced-note", op: "upsert", baseRevision: 3, hash }));
        if (scenario === "deleted destination") {
          expect(dirty).toContainEqual(expect.objectContaining({ entryId: "removed-note", op: "delete", baseRevision: 5 }));
        }
        expect(deps.notifyError).not.toHaveBeenCalled();
      } finally {
        connection.abort();
        await controller.stop();
        await store.close();
      }
    },
  );

  it("publishes the local store only after verifying its remote vault", async () => {
    const controller = new SyncController(createDeps());
    const { signal } = new AbortController();
    try {
      await controller.initializeStore("original", signal);
      await expect(controller.initializeStore("other", signal)).rejects.toThrow("different remote vault");
      expect(controller.hasStore()).toBe(false);
      expect(await controller.readStoredConnection()).toMatchObject({ remoteVaultId: "original" });
      await controller.initializeStore("original", signal);
      expect(controller.hasStore()).toBe(true);
    } finally {
      await controller.stop();
    }
  });

  it("reconciles a reused source path against its original remote revision when excluding a pending rename", async () => {
    const plugin = createTestPlugin();
    const vault = new InMemoryVaultAdapter();
    const rules: SyncFileRules = { ...DEFAULT_SYNC_FILE_RULES, excludedFolders: [] };
    const controller = new SyncController(createDeps({ plugin, getSyncFileRules: () => rules }));
    vi.spyOn(ObsidianSyncVaultAdapter.prototype, "listFiles").mockImplementation(async () =>
      (await vault.listFiles()).filter(file => controller.shouldSyncPath(file.path)));
    await controller.initializeStore("vault-1", new AbortController().signal);
    const store = await createDexieSyncStore(plugin);
    try {
      const path = "a.pdf";
      const moved = "Archive/a.pdf";
      await vault.writeText(moved, "original");
      await store.upsertEntry({
        entryId: "original", path, revision: 1, blobId: "original-blob", hash: await hashBytes(await vault.readBytes(moved)),
        deleted: false, updatedAt: 1, localMtime: null, localSize: null,
      });
      await controller.syncNow();
      expect(await store.getEntryByPath(moved)).toMatchObject({ entryId: "original" });
      await vault.writeText(path, "replacement");
      await controller.syncNow();
      expect(await store.listDirtyEntries()).toHaveLength(2);
      await controller.updateDeviceFileRules(async (changed) => { changed(); rules.excludedFolders = ["Archive"]; return true; });
      const replacementHash = await hashBytes(await vault.readBytes(path));
      expect(await store.getEntryByPath(path)).toMatchObject({ entryId: "original", hash: replacementHash });
      expect(await store.listDirtyEntries()).toMatchObject([{ entryId: "original", baseRevision: 1, hash: replacementHash }]);
      expect(await vault.readText(moved)).toBe("original");
      await controller.updateDeviceFileRules(async (changed) => { changed(); rules.excludedFolders = []; return true; });
      const archived = await store.getEntryByPath(moved);
      expect(archived?.entryId).toBeDefined();
      expect(archived?.entryId).not.toBe("original");
      expect(await store.listDirtyEntries()).toHaveLength(2);
    } finally {
      await store.close();
      await controller.stop();
    }
  });

  it("saves rapid rule changes before draining transfers and scans the latest selection once", async () => {
    const order: string[] = [];
    const drain = vi.spyOn(SyncEngine.prototype, "flushDebouncedPushAndWaitForInFlight").mockImplementation(async () => {
      order.push("drain");
    });
    vi.spyOn(SyncEngine.prototype, "hasStore").mockReturnValue(true);
    vi.spyOn(SyncEngine.prototype, "reconcileOnce").mockImplementation(async () => {
      order.push("scan");
      return { filesScanned: 1, filesQueuedForUpsert: 1, filesQueuedForDelete: 0 };
    });
    vi.spyOn(SyncEngine.prototype, "syncNow").mockImplementation(async () => {
      order.push("sync");
      return true;
    });
    const controller = new SyncController(createDeps());
    const update = () => controller.updateDeviceFileRules(async (onChange) => {
      onChange();
      order.push("save");
      return true;
    });
    const noChange = () => controller.updateDeviceFileRules(async () => false);
    const invalidate = vi.spyOn(SyncEngine.prototype, "invalidateDeviceFileRules");
    await noChange();
    expect(invalidate).not.toHaveBeenCalled();
    expect(order).toEqual([]);
    await Promise.all([update(), update(), noChange()]);
    expect(invalidate).toHaveBeenCalledTimes(2);
    expect(order).toEqual(["save", "save", "drain", "scan", "sync"]);
    expect(drain).toHaveBeenCalledTimes(1);
  });

  it("keeps realtime connected and reschedules file sync cycles in periodic mode", async () => {
    vi.useFakeTimers();
    vi.spyOn(SyncEngine.prototype, "reconcileOnce").mockResolvedValue({
      filesScanned: 1,
      filesQueuedForUpsert: 0,
      filesQueuedForDelete: 0,
    });
    vi.spyOn(SyncEngine.prototype, "waitForLocalMutationWork").mockResolvedValue();
    const syncNow = vi
      .spyOn(SyncEngine.prototype, "syncNow")
      .mockResolvedValue(true);
    const startAutoSync = vi
      .spyOn(SyncEngine.prototype, "startAutoSync")
      .mockResolvedValue(true);
    vi.spyOn(SyncEngine.prototype, "stopAutoSync").mockImplementation(() => {});
    vi.spyOn(SyncEngine.prototype, "setStorageStatusWatching").mockImplementation(
      () => {},
    );
    const controller = new SyncController(
      createDeps({ getSyncIntervalMs: () => 180_000 }),
    );

    await controller.ensureAutoSyncState();
    expect(syncNow).toHaveBeenCalledTimes(1);
    expect(startAutoSync).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(180_000);
    expect(syncNow).toHaveBeenCalledTimes(2);

    controller.stopAutoSyncAndMarkPaused();
    await vi.advanceTimersByTimeAsync(180_000);
    expect(syncNow).toHaveBeenCalledTimes(2);
  });

  it("stops periodic sync on a server pause without disconnecting or deleting the store", async () => {
    vi.useFakeTimers();
    vi.spyOn(SyncEngine.prototype, "startAutoSync").mockResolvedValue(true);
    vi.spyOn(SyncEngine.prototype, "reconcileOnce").mockRejectedValue(new ApiRequestError(503, "sync_paused", "paused"));
    const stop = vi.spyOn(SyncEngine.prototype, "stopAutoSync").mockImplementation(() => {});
    const detach = vi.spyOn(SyncEngine.prototype, "detachStore");
    const onSyncPaused = vi.fn();
    const onRemoteVaultUnavailable = vi.fn();
    const controller = new SyncController(createDeps({ getSyncIntervalMs: () => 1_000, onSyncPaused, onRemoteVaultUnavailable }));
    await controller.ensureAutoSyncState();
    expect(onSyncPaused).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(SyncEngine.prototype.reconcileOnce).toHaveBeenCalledTimes(1);
    expect(detach).not.toHaveBeenCalled();
    expect(onRemoteVaultUnavailable).not.toHaveBeenCalled();
  });

  it("records a sync failure once before showing the existing error notice", async () => {
    const diagnostics = new InMemorySyncDiagnostics("test");
    const notifyError = vi.fn();
    vi.spyOn(SyncEngine.prototype, "reconcileOnce").mockRejectedValue(
      new Error("sync failed"),
    );
    const controller = new SyncController(
      createDeps({ diagnostics, notifyError }),
    );

    await controller.syncNow();

    const snapshot = diagnostics.getSnapshot();
    expect(snapshot.count).toBe(2);
    expect(snapshot.text).toContain("sync_started");
    expect(snapshot.text).toContain("ERROR sync_error");
    expect(snapshot.text).toContain('name="Error"');
    expect(snapshot.text).toContain('message="sync failed"');
    expect(notifyError).toHaveBeenCalledWith(
      expect.any(Error),
      "auto_sync",
    );
  });

  it.each(["startup", "manual"] as const)(
    "scans once and pulls after starting the auto loop when %s requests the shared scan first",
    async (first) => {
      const deps = createDeps();
      const controller = new SyncController(deps);
      await controller.initializeStore("vault-1", new AbortController().signal);

      const scanStarted = Promise.withResolvers<void>();
      const finishScan = Promise.withResolvers<void>();
      const getFiles = vi.spyOn(deps.plugin.app.vault, "getFiles");
      const listFiles = ObsidianSyncVaultAdapter.prototype.listFiles;
      vi.spyOn(ObsidianSyncVaultAdapter.prototype, "listFiles").mockImplementationOnce(
        async function (this: ObsidianSyncVaultAdapter) {
          scanStarted.resolve();
          await finishScan.promise;
          return listFiles.call(this);
        },
      );
      const start = vi.spyOn(SyncEngine.prototype, "startAutoSync").mockResolvedValue(true);
      const pullAndPush = vi.spyOn(SyncEngine.prototype, "syncNow").mockImplementation(async () => {
        expect(start).toHaveBeenCalledOnce();
        return true;
      });
      try {
        const initial = first === "startup" ? controller.ensureAutoSyncState() : controller.syncNow();
        await scanStarted.promise;
        const concurrent = first === "startup" ? controller.syncNow() : controller.ensureAutoSyncState();
        finishScan.resolve();
        await Promise.all([initial, concurrent]);
        expect(getFiles).toHaveBeenCalledOnce();
        expect(start).toHaveBeenCalledOnce();
        expect(pullAndPush).toHaveBeenCalledOnce();

        await controller.syncNow();
        expect(getFiles).toHaveBeenCalledTimes(2);
        expect(pullAndPush).toHaveBeenCalledTimes(2);
      } finally {
        finishScan.resolve();
        await controller.stop();
      }
    },
  );

  it.each(["startup", "manual"] as const)(
    "shares same-turn requests for a vault with polled files when %s is first",
    async (first) => {
      const deps = createDeps({
        getVaultConfigSyncRules: () => ({ ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled: true }),
      });
      const controller = new SyncController(deps);
      await controller.initializeStore("vault-1", new AbortController().signal);
      const scans = vi.spyOn(deps.plugin.app.vault, "getFiles");
      const start = vi.spyOn(SyncEngine.prototype, "startAutoSync").mockResolvedValue(true);
      const sync = vi.spyOn(SyncEngine.prototype, "syncNow").mockResolvedValue(true);
      try {
        const firstRequest = first === "startup" ? controller.ensureAutoSyncState() : controller.syncNow();
        const secondRequest = first === "startup" ? controller.syncNow() : controller.ensureAutoSyncState();
        await Promise.all([firstRequest, secondRequest]);
        expect(scans).toHaveBeenCalledOnce();
        expect(start).toHaveBeenCalledOnce();
        expect(sync).toHaveBeenCalledOnce();
        expect(start).toHaveBeenCalledBefore(sync);
      } finally {
        await controller.stop();
      }
    },
  );

  it.each(["hidden folder", "vault config"] as const)(
    "shares one fresh scan for manual requests after the %s was listed",
    async (source) => {
      const deps = createDeps({
        getSyncFileRules: () => ({
          ...DEFAULT_SYNC_FILE_RULES,
          includedHiddenFolders: source === "hidden folder" ? [".assets"] : [],
        }),
        getVaultConfigSyncRules: () => ({
          ...DEFAULT_VAULT_CONFIG_SYNC_RULES,
          enabled: source === "vault config",
        }),
      });
      const controller = new SyncController(deps);
      const { vault } = deps.plugin.app;
      const folder = source === "hidden folder" ? ".assets" : vault.configDir;
      const path = `${folder}/${source === "hidden folder" ? "note.md" : "app.json"}`;
      await vault.adapter.mkdir(folder);
      await controller.initializeStore("vault-1", new AbortController().signal);
      const store = await createDexieSyncStore(deps.plugin);
      const listed = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const listConfig = ObsidianVaultConfigSource.prototype.listFiles;
      vi.spyOn(ObsidianVaultConfigSource.prototype, "listFiles").mockImplementationOnce(
        async function (this: ObsidianVaultConfigSource) {
          const snapshot = await listConfig.call(this);
          listed.resolve();
          await release.promise;
          return snapshot;
        },
      );
      const scans = vi.spyOn(vault, "getFiles");
      const start = vi.spyOn(SyncEngine.prototype, "startAutoSync").mockResolvedValue(true);
      const sync = vi.spyOn(SyncEngine.prototype, "syncNow").mockResolvedValue(true);
      try {
        const startup = controller.ensureAutoSyncState();
        await listed.promise;
        await vault.adapter.write(path, "{}");
        const manual = [controller.syncNow(), controller.syncNow(), controller.syncNow()];
        release.resolve();
        await Promise.all([startup, ...manual]);
        expect(scans).toHaveBeenCalledTimes(2);
        expect(start).toHaveBeenCalledOnce();
        expect(sync).toHaveBeenCalledOnce();
        expect(start).toHaveBeenCalledBefore(sync);
        const entry = await store.getEntryByPath(path);
        expect(entry).toMatchObject({ path });
        expect(await store.listDirtyEntries()).toMatchObject([{ entryId: entry?.entryId, op: "upsert" }]);
      } finally {
        release.resolve();
        await controller.stop();
        await store.close();
      }
    },
  );

  it("runs the queued manual scan even if reporting the previous failure throws", async () => {
    const controller = new SyncController(createDeps({
      getVaultConfigSyncRules: () => ({ ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled: true }),
      notifyError: () => { throw new Error("reporting failed"); },
    }));
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const scan = vi.spyOn(SyncEngine.prototype, "reconcileOnce")
      .mockImplementationOnce(async () => {
        started.resolve();
        await release.promise;
        throw new Error("scan failed");
      })
      .mockResolvedValue({ filesScanned: 0, filesQueuedForUpsert: 0, filesQueuedForDelete: 0 });
    const sync = vi.spyOn(SyncEngine.prototype, "syncNow").mockResolvedValue(true);
    try {
      const first = controller.syncNow();
      await started.promise;
      const queued = controller.syncNow();
      release.resolve();
      await expect(first).rejects.toThrow("reporting failed");
      await queued;
      expect(scan).toHaveBeenCalledTimes(2);
      expect(sync).toHaveBeenCalledOnce();
    } finally {
      release.resolve();
      await controller.stop();
    }
  });

  it("waits for startup sync when persisted pending mutations remain", async () => {
    const diagnostics = new InMemorySyncDiagnostics("test");
    const reconcileOnce = vi.spyOn(SyncEngine.prototype, "reconcileOnce").mockResolvedValue({
      filesScanned: 1,
      filesQueuedForUpsert: 0,
      filesQueuedForDelete: 0,
    });
    const hasPendingMutations = vi
      .spyOn(SyncEngine.prototype, "hasPendingMutations")
      .mockResolvedValue(true);
    const startAutoSync = vi
      .spyOn(SyncEngine.prototype, "startAutoSync")
      .mockResolvedValue(true);
    const syncNow = vi
      .spyOn(SyncEngine.prototype, "syncNow")
      .mockImplementation(async () => {
        expect(diagnostics.getSnapshot().text).not.toContain("sync_completed");
        return true;
      });

    const controller = new SyncController(createDeps({ diagnostics }));

    await controller.ensureAutoSyncState();

    expect(startAutoSync).toHaveBeenCalledTimes(1);
    expect(syncNow).toHaveBeenCalledTimes(1);
    expect(reconcileOnce.mock.invocationCallOrder[0]).toBeLessThan(
      hasPendingMutations.mock.invocationCallOrder[0] ?? 0,
    );
    expect(startAutoSync.mock.invocationCallOrder[0]).toBeLessThan(
      syncNow.mock.invocationCallOrder[0] ?? 0,
    );
    expect(diagnostics.getSnapshot().text).toContain("sync_completed");
  });

  it("does not schedule a startup push when reconcile found no changes and nothing is pending", async () => {
    vi.spyOn(SyncEngine.prototype, "reconcileOnce").mockResolvedValue({
      filesScanned: 1,
      filesQueuedForUpsert: 0,
      filesQueuedForDelete: 0,
    });
    vi.spyOn(SyncEngine.prototype, "hasPendingMutations").mockResolvedValue(false);
    vi.spyOn(SyncEngine.prototype, "startAutoSync").mockResolvedValue(true);
    const notifyLocalChange = vi
      .spyOn(SyncEngine.prototype, "notifyLocalChange")
      .mockImplementation(() => {});

    const controller = new SyncController(createDeps());

    await controller.ensureAutoSyncState();

    expect(notifyLocalChange).toHaveBeenCalledTimes(0);
  });

  it("resumes an already active auto sync loop without forcing reconnect", async () => {
    vi.spyOn(SyncEngine.prototype, "hasStore").mockReturnValue(true);
    vi.spyOn(SyncEngine.prototype, "startAutoSync").mockResolvedValue(false);
    const resumeAutoSyncConnection = vi
      .spyOn(SyncEngine.prototype, "resumeAutoSyncConnection")
      .mockResolvedValue();
    const reconnectAutoSync = vi
      .spyOn(SyncEngine.prototype, "reconnectAutoSync")
      .mockImplementation(() => {});

    const controller = new SyncController(createDeps());

    await controller.resumeAutoSync();

    expect(resumeAutoSyncConnection).toHaveBeenCalledTimes(1);
    expect(reconnectAutoSync).not.toHaveBeenCalled();
  });

  it("starts auto sync on resume when the loop is not active", async () => {
    vi.spyOn(SyncEngine.prototype, "hasStore").mockReturnValue(true);
    const startAutoSync = vi
      .spyOn(SyncEngine.prototype, "startAutoSync")
      .mockResolvedValue(true);
    const resumeAutoSyncConnection = vi
      .spyOn(SyncEngine.prototype, "resumeAutoSyncConnection")
      .mockResolvedValue();

    const controller = new SyncController(createDeps());

    await controller.resumeAutoSync();

    expect(startAutoSync).toHaveBeenCalledTimes(1);
    expect(resumeAutoSyncConnection).not.toHaveBeenCalled();
  });

  it("stops auto sync and reports paused", () => {
    const stopAutoSync = vi
      .spyOn(SyncEngine.prototype, "stopAutoSync")
      .mockImplementation(() => {});
    const setStorageStatusWatching = vi
      .spyOn(SyncEngine.prototype, "setStorageStatusWatching")
      .mockImplementation(() => {});
    const controller = new SyncController(createDeps());

    controller.stopAutoSyncAndMarkPaused();

    expect(setStorageStatusWatching).toHaveBeenCalledWith(false);
    expect(stopAutoSync).toHaveBeenCalledTimes(1);
    expect(controller.getSyncState()).toBe("paused");
    expect(controller.getSyncPercent()).toBe(0);
  });

  it("watches storage status while auto sync starts for a connected vault", async () => {
    vi.spyOn(SyncEngine.prototype, "reconcileOnce").mockResolvedValue({
      filesScanned: 1,
      filesQueuedForUpsert: 0,
      filesQueuedForDelete: 0,
    });
    vi.spyOn(SyncEngine.prototype, "hasPendingMutations").mockResolvedValue(false);
    vi.spyOn(SyncEngine.prototype, "startAutoSync").mockResolvedValue(true);
    const setStorageStatusWatching = vi
      .spyOn(SyncEngine.prototype, "setStorageStatusWatching")
      .mockImplementation(() => {});

    const controller = new SyncController(createDeps());

    await controller.ensureAutoSyncState();

    expect(setStorageStatusWatching).toHaveBeenCalledWith(true);
  });

  it("does not watch storage status without an active authenticated vault", async () => {
    const stopAutoSync = vi
      .spyOn(SyncEngine.prototype, "stopAutoSync")
      .mockImplementation(() => {});
    const setStorageStatusWatching = vi
      .spyOn(SyncEngine.prototype, "setStorageStatusWatching")
      .mockImplementation(() => {});
    const controller = new SyncController(
      createDeps({
        hasActiveRemoteVaultSession: () => false,
        hasAuthenticatedSession: () => false,
      }),
    );

    await controller.ensureAutoSyncState();

    expect(setStorageStatusWatching).toHaveBeenCalledWith(false);
    expect(stopAutoSync).toHaveBeenCalledTimes(1);
    expect(controller.getStorageStatus()).toBeNull();
  });

  it("clears storage watching when local sync state is reset", async () => {
    const stopAutoSync = vi
      .spyOn(SyncEngine.prototype, "stopAutoSync")
      .mockImplementation(() => {});
    vi.spyOn(SyncEngine.prototype, "detachStore").mockReturnValue(null);
    const setStorageStatusWatching = vi
      .spyOn(SyncEngine.prototype, "setStorageStatusWatching")
      .mockImplementation(() => {});
    const controller = new SyncController(createDeps());

    await controller.resetLocalSyncState();

    expect(setStorageStatusWatching).toHaveBeenCalledWith(false);
    expect(stopAutoSync).toHaveBeenCalledTimes(1);
    expect(controller.getStorageStatus()).toBeNull();
  });

  it("shows offline instead of not ready when a stored vault cannot activate offline", async () => {
    const notifyError = vi.fn();
    const controller = new SyncController(
      createDeps({
        hasActiveRemoteVaultSession: () => false,
        hasConnectedRemoteVault: () => true,
        isOffline: () => true,
        notifyError,
      }),
    );

    await controller.ensureAutoSyncState();

    expect(controller.getSyncState()).toBe("offline");
    expect(controller.getSyncPercent()).toBe(0);
    expect(notifyError).not.toHaveBeenCalled();
  });

  it("preserves offline while a stored vault is still inactive", async () => {
    const controller = new SyncController(
      createDeps({
        hasActiveRemoteVaultSession: () => false,
        hasConnectedRemoteVault: () => true,
        isOffline: () => false,
      }),
    );
    controller.markOffline();

    await controller.ensureAutoSyncState();

    expect(controller.getSyncState()).toBe("offline");
  });

  it("keeps attention needed when an inactive stored vault had a non-offline failure", async () => {
    const controller = new SyncController(
      createDeps({
        hasActiveRemoteVaultSession: () => false,
        hasConnectedRemoteVault: () => true,
        isOffline: () => false,
      }),
    );
    controller.markOffline();
    controller.markAttentionNeeded();

    await controller.resumeAutoSync();

    expect(controller.getSyncState()).toBe("attention_needed");
  });

  it("does not enqueue a quit wait when nothing is in flight", () => {
    const addPromise = vi.fn();
    const controller = new SyncController(createDeps());

    expect(controller.hasInFlightSync()).toBe(false);
    controller.queueQuitInFlightSyncWait({ addPromise }, 3_000);

    expect(addPromise).not.toHaveBeenCalled();
  });

  it("enqueues a quit wait while a periodic sync is in flight", async () => {
    vi.spyOn(SyncEngine.prototype, "reconcileOnce").mockResolvedValue({
      filesScanned: 1,
      filesQueuedForUpsert: 0,
      filesQueuedForDelete: 0,
    });
    vi.spyOn(SyncEngine.prototype, "startAutoSync").mockResolvedValue(true);
    vi.spyOn(SyncEngine.prototype, "setStorageStatusWatching").mockImplementation(
      () => {},
    );
    const flush = vi
      .spyOn(SyncEngine.prototype, "flushDebouncedPushAndWaitForInFlight")
      .mockResolvedValue();
    let releaseSync!: (value: boolean) => void;
    vi.spyOn(SyncEngine.prototype, "syncNow").mockImplementation(
      async () =>
        await new Promise<boolean>((resolve) => {
          releaseSync = resolve;
        }),
    );
    const stopAutoSync = vi
      .spyOn(SyncEngine.prototype, "stopAutoSync")
      .mockImplementation(() => {});
    const closeStore = vi
      .spyOn(SyncEngine.prototype, "closeStore")
      .mockResolvedValue();
    const controller = new SyncController(
      createDeps({ getSyncIntervalMs: () => 180_000 }),
    );

    const started = controller.ensureAutoSyncState();
    await vi.waitFor(() => {
      expect(SyncEngine.prototype.syncNow).toHaveBeenCalledTimes(1);
    });
    expect(controller.hasInFlightSync()).toBe(true);

    const addPromise = vi.fn();
    controller.queueQuitInFlightSyncWait({ addPromise }, 5_000);
    expect(addPromise).toHaveBeenCalledTimes(1);

    const queued = addPromise.mock.calls[0]?.[0] as Promise<unknown>;
    let settled = false;
    void queued.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(flush).toHaveBeenCalledTimes(1);
    expect(stopAutoSync).not.toHaveBeenCalled();
    expect(closeStore).not.toHaveBeenCalled();

    releaseSync(true);
    await expect(queued).resolves.toBeUndefined();
    expect(settled).toBe(true);
    await started;
    expect(stopAutoSync).not.toHaveBeenCalled();
    expect(closeStore).not.toHaveBeenCalled();
  });

  it("enqueues a quit wait when the engine has in-flight local work", () => {
    vi.spyOn(SyncEngine.prototype, "hasInFlightSyncWork").mockReturnValue(true);
    const addPromise = vi.fn();
    const controller = new SyncController(createDeps());

    expect(controller.hasInFlightSync()).toBe(true);
    controller.queueQuitInFlightSyncWait({ addPromise }, 3_000);

    expect(addPromise).toHaveBeenCalledTimes(1);
  });

  it("resolves in-flight wait when the grace timeout elapses without stopping", async () => {
    vi.useFakeTimers();
    vi.spyOn(SyncEngine.prototype, "flushDebouncedPushAndWaitForInFlight").mockImplementation(
      async () => await new Promise<void>(() => {}),
    );
    const stopAutoSync = vi
      .spyOn(SyncEngine.prototype, "stopAutoSync")
      .mockImplementation(() => {});
    const closeStore = vi
      .spyOn(SyncEngine.prototype, "closeStore")
      .mockResolvedValue();
    const controller = new SyncController(createDeps());

    let settled = false;
    const wait = controller.waitForInFlightSync(2_000).then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1_999);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await expect(wait).resolves.toBeUndefined();
    expect(settled).toBe(true);
    expect(stopAutoSync).not.toHaveBeenCalled();
    expect(closeStore).not.toHaveBeenCalled();
  });

  it("returns no blocked sync files without an active authenticated remote vault session", async () => {
    const listBlockedSyncFiles = vi
      .spyOn(SyncEngine.prototype, "listBlockedSyncFiles")
      .mockResolvedValue([
        {
          path: "large.md",
          reason: "file_too_large",
          encryptedSizeBytes: 12_400_000,
          maxFileSizeBytes: 10_000_000,
        },
      ]);
    const controller = new SyncController(
      createDeps({
        hasActiveRemoteVaultSession: () => false,
      }),
    );

    await expect(controller.listBlockedSyncFiles()).resolves.toEqual([]);
    expect(listBlockedSyncFiles).not.toHaveBeenCalled();
  });
});

function createDeps(
  overrides: Partial<ConstructorParameters<typeof SyncController>[0]> = {},
): ConstructorParameters<typeof SyncController>[0] {
  return {
    plugin: createTestPlugin(),
    getApiBaseUrl: () => "http://127.0.0.1:8787",
    getSyncToken: async () => createToken(),
    invalidateSyncToken: vi.fn(),
    getRemoteVaultKey: () => new Uint8Array(32),
    getSyncFileRules: () => DEFAULT_SYNC_FILE_RULES,
    getVaultConfigSyncRules: () => DEFAULT_VAULT_CONFIG_SYNC_RULES,
    getSyncIntervalMs: () => 0,
    hasActiveRemoteVaultSession: () => true,
    hasConnectedRemoteVault: () => true,
    hasAuthenticatedSession: () => true,
    diagnostics: new InMemorySyncDiagnostics("test"),
    notifyError: vi.fn(),
    ...overrides,
  };
}

function createToken(): SyncTokenResponse {
  return {
    token: "sync-token",
    expiresAt: 1_000,
    vaultId: "vault-1",
    localVaultId: "local-vault-1",
  };
}
