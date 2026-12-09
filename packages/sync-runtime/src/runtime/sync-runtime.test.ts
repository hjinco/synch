import { createSyncRuntime } from "./host";
import { testPlatform } from "../test-support/platform";
import { SyncBlobClient } from "../remote/transfer/blob-client";
import { DEFAULT_SYNC_FILE_RULES } from "../rules/policy";
import { DEFAULT_VAULT_CONFIG_SYNC_RULES } from "../rules/policy";
import { describe, expect, vi } from "vitest";
import { createDeferred } from "../test-support/clock/deferred";
import { useTestTimers } from "../test-support/clock/timers";
import { createTestSyncStore } from "../test-support/memory/in-memory-sync-store";
import { InMemoryVaultAdapter } from "../test-support/memory/in-memory-vault-adapter";
import { it } from "../test-support/memory/store-test";
import { failEntryOp } from "../test-support/memory/entry-ops";
import { createToken, queueMutation, syncedEntry } from "../test-support/fixtures/sync";
import { encodeUtf8, hashBytes } from "../content/content";
import { SyncContentRuntime } from "../content/content-runtime";
import { encryptSyncBlob } from "../crypto/crypto";
import { createRecorder } from "./__tests__/event-helpers";
import {
  arrangePendingUpsertWithCachedBase,
  encryptRemoteMetadata,
  encryptTestBlob,
  hashText,
  remotePage,
  singlePageSession,
  TEST_VAULT_KEY,
} from "../test-support/scenarios/pull";
import { SyncRealtimeClient } from "../remote/realtime/client";
import { MockWebSocket, waitForSentMessage } from "../remote/realtime/__tests__/helpers";
import { wasmRuntime } from "../wasm";
import { CONFIG_DIR, createTestRuntime } from "./__tests__/runtime-helpers";
import { applyLocalState, applyRemoteState, getLocalStateById, getRemoteStateById } from "../test-support/entries";

describe("SyncRuntime", () => {
  it.for(["newer refresh", "reattachment"] as const)("discards a late progress count after %s", async (change, { store }) => {
    const pending = createDeferred<{ completedEntries: number; totalEntries: number }>();
    const started = createDeferred();
    vi.spyOn(store, "countSyncProgress").mockImplementationOnce(() => {
      started.resolve();
      return pending.promise;
    });
    const setSyncProgress = vi.fn();
    const { syncRuntime } = createTestRuntime(new InMemoryVaultAdapter(), { setSyncProgress });
    syncRuntime.setStore(store);
    try {
      const first = syncRuntime.refreshSyncProgress();
      await started.promise;
      if (change === "reattachment") {
        syncRuntime.detachStore();
        syncRuntime.setStore(store);
      } else {
        await syncRuntime.refreshSyncProgress();
      }
      pending.resolve({ completedEntries: 9, totalEntries: 10 });
      await first;
      expect(setSyncProgress.mock.calls).toEqual(change === "reattachment" ? [] : [[await store.countSyncProgress()]]);
    } finally {
      await syncRuntime.dispose();
    }
  });

  it("restores vault progress after a failed scan and preserves the original error", async ({ store }) => {
    const vault = new InMemoryVaultAdapter();
    const error = new Error("scan failed");
    vi.spyOn(vault, "listFiles").mockRejectedValueOnce(error);
    const setSyncProgress = vi.fn();
    const { syncRuntime } = createTestRuntime(vault, { setSyncProgress });
    syncRuntime.setStore(store);
    try {
      await expect(syncRuntime.reconcileOnce()).rejects.toBe(error);
      expect(setSyncProgress).toHaveBeenLastCalledWith(await store.countSyncProgress());
    } finally {
      await syncRuntime.dispose();
    }
  });

  it("preserves the sync error when refreshing progress also fails", async ({ store }) => {
    const vault = new InMemoryVaultAdapter();
    const error = new Error("scan failed");
    vi.spyOn(vault, "listFiles").mockRejectedValueOnce(error);
    vi.spyOn(store, "countSyncProgress").mockRejectedValueOnce(new Error("counts unavailable"));
    const { syncRuntime } = createTestRuntime(vault);
    syncRuntime.setStore(store);
    try {
      await expect(syncRuntime.reconcileOnce()).rejects.toBe(error);
      await expect(syncRuntime.reconcileOnce()).resolves.toMatchObject({ filesScanned: 0 });
    } finally {
      await syncRuntime.dispose();
    }
  });

  it("calls the current callback on the original application object", async () => {
    const app = testPlatform();
    const runtime = createSyncRuntime(app);
    try {
      const queued = vi.fn();
      app.onLocalChangeQueued = queued;
      runtime.notifyLocalChange();
      expect(queued).toHaveBeenCalledOnce();
      expect(queued.mock.contexts[0]).toBe(app);
    } finally {
      await runtime.dispose();
    }
  });

  it.for(["pull", "push"] as const)("rejects a store switch while preparing %s and releases progress", async (kind, { store }) => {
    const replacement = createTestSyncStore();
    const session = singlePageSession(0, []);
    const open = vi.spyOn(SyncRealtimeClient.prototype, "openSession").mockResolvedValue(session);
    const onSyncError = vi.fn();
    const setSyncProgress = vi.fn();
    const { syncRuntime } = createTestRuntime(new InMemoryVaultAdapter(), {
      onSyncError, setSyncProgress,
      onReconcileStatusChange: active => {
        if (!active) syncRuntime.setStore(replacement);
      },
    });
    syncRuntime.setStore(store);
    try {
      await syncRuntime.startAutoSync();
      syncRuntime.invalidateDeviceFileRules();
      if (kind === "pull") {
        expect(await syncRuntime.syncNow()).toBe(false);
      } else {
        syncRuntime.notifyLocalChange();
        await syncRuntime.flushDebouncedPushAndWaitForInFlight();
      }
      expect(onSyncError).toHaveBeenCalledExactlyOnceWith(
        new Error(`Sync store changed during ${kind}.`), "auto_sync",
      );
      expect(setSyncProgress).toHaveBeenLastCalledWith(await replacement.countSyncProgress());
      expect(await syncRuntime.syncNow()).toBe(true);
      expect(await store.getCursor()).toBe(0);
    } finally {
      open.mockRestore();
      await syncRuntime.dispose();
      await replacement.close();
    }
  });

  it.for(["push", "pull"] as const)("rejects a reattached store during %s authorization", async (kind, { store }) => {
    const session = singlePageSession(0, []);
    const open = vi.spyOn(SyncRealtimeClient.prototype, "openSession").mockResolvedValue(session);
    const list = vi.spyOn(session, "listEntryStates");
    const commit = vi.spyOn(session, "commitMutations");
    const onSyncError = vi.fn();
    const getSyncToken = vi.fn(async () => createToken());
    const { syncRuntime } = createTestRuntime(new InMemoryVaultAdapter(), { getSyncToken, onSyncError });
    syncRuntime.setStore(store);
    try {
      await syncRuntime.startAutoSync();
      await syncRuntime.connect();
      list.mockClear();
      getSyncToken.mockImplementationOnce(async () => {
        syncRuntime.detachStore();
        syncRuntime.setStore(store);
        return createToken();
      });
      if (kind === "push") {
        syncRuntime.notifyLocalChange();
        await syncRuntime.flushDebouncedPushAndWaitForInFlight();
      } else {
        await syncRuntime.requestPull();
      }
      expect(onSyncError).toHaveBeenCalledExactlyOnceWith(
        new Error("Sync store changed during " + kind + "."), "auto_sync",
      );
      expect(list).not.toHaveBeenCalled();
      expect(commit).not.toHaveBeenCalled();
      expect(await syncRuntime.syncNow()).toBe(true);
    } finally {
      open.mockRestore();
      await syncRuntime.dispose();
    }
  });

  it("discards a file listing if the store was detached while scanning", async ({ store }) => {
    const vault = new InMemoryVaultAdapter();
    const { syncRuntime } = createTestRuntime(vault);
    syncRuntime.setStore(store);
    try {
      vi.spyOn(vault, "listFiles").mockImplementationOnce(async () => {
        syncRuntime.detachStore();
        syncRuntime.setStore(store);
        return [];
      });
      await expect(syncRuntime.reconcileOnce()).rejects.toThrow("Sync store changed during local work.");
      expect(await syncRuntime.reconcileOnce()).toMatchObject({ filesScanned: 0 });
    } finally {
      await syncRuntime.dispose();
    }
  });

  it("rejects a stale scan before saving hashes to a reattached store", async ({ store }) => {
    const vault = new InMemoryVaultAdapter();
    vault.seedText("note.md", "local");
    const { syncRuntime } = createTestRuntime(vault);
    syncRuntime.setStore(store);
    try {
      const read = vault.readBytes.bind(vault);
      vi.spyOn(vault, "readBytes").mockImplementationOnce(async path => {
        syncRuntime.detachStore();
        syncRuntime.setStore(store);
        return read(path);
      });
      await expect(syncRuntime.reconcileOnce()).rejects.toThrow("Sync store changed during local work.");
      expect(await store.listDirtyEntries()).toEqual([]);
      await expect(syncRuntime.reconcileOnce()).resolves.toMatchObject({ filesQueuedForUpsert: 1 });
    } finally {
      await syncRuntime.dispose();
    }
  });

  it.for([true, false])("recovers a missing confirmation without repeating the restore (auto sync=%s)", async (auto, { store }) => {
    useTestTimers();
    const vault = new InMemoryVaultAdapter();
    const file = { entryId: "note", path: "note.md", blobId: "old-blob" };
    const text = "restored note";
    const hash = await hashText(text);
    const encryptedMetadata = await encryptRemoteMetadata({ ...file, revision: 1, hash });
    const bytes = await encryptSyncBlob(TEST_VAULT_KEY, encodeUtf8(text), { blobId: file.blobId });
    const session = await remotePage(1, [{ ...file, revision: 3, hash }]);
    const list = vi.spyOn(session, "listEntryStates");
    session.listEntryVersions = async () => ({
      entryId: file.entryId, hasMore: false, nextBefore: null,
      versions: [{
        versionId: "old", sourceRevision: 1, op: "upsert", blobId: file.blobId,
        encryptedMetadata, reason: "before_delete", capturedAt: 1,
      }],
    });
    const restore = vi.fn(async () => ({ cursor: 1, results: [] }));
    session.restoreEntryVersions = restore;
    const open = vi.spyOn(SyncRealtimeClient.prototype, "openSession").mockResolvedValue(session);
    let defer = true;
    const { syncRuntime, setHttpHandler } = createTestRuntime(vault, { shouldDeferSyncWork: () => defer });
    setHttpHandler(async () => ({ status: 200, arrayBuffer: bytes.slice().buffer }));
    syncRuntime.setStore(store);
    try {
      if (auto) await syncRuntime.startAutoSync();
      await expect(syncRuntime.restoreDeletedEntries([{ entryId: file.entryId, revision: 2 }]))
        .rejects.toThrow("Restore results do not match");
      if (auto) {
        expect(list).not.toHaveBeenCalled();
        list.mockRejectedValueOnce(new Error("offline"));
        defer = false;
        await syncRuntime.flushDebouncedPushAndWaitForInFlight();
        expect(list).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(1_000);
        await syncRuntime.flushDebouncedPushAndWaitForInFlight();
        await vi.advanceTimersByTimeAsync(30_000);
      }
      expect(await vault.readBytes(file.path)).toEqual(encodeUtf8(text));
      expect(await store.getCursor()).toBe(1);
      expect(restore).toHaveBeenCalledOnce();
      expect(list).toHaveBeenCalledTimes(auto ? 2 : 1);
      expect(open).toHaveBeenCalledOnce();
    } finally {
      open.mockRestore();
      await syncRuntime.dispose();
    }
  });

  it("rejects a history lookup that finishes reading the store after disposal", async ({ store }) => {
    const resume = createDeferred();
    await store.upsertEntry(syncedEntry({ entryId: "note", path: "note.md", blobId: "blob", hash: "hash" }));
    const read = store.readEntries.bind(store);
    vi.spyOn(store, "readEntries").mockImplementationOnce(async lookups => {
      await resume.promise;
      return read(lookups);
    });
    const { syncRuntime } = createTestRuntime(new InMemoryVaultAdapter());
    syncRuntime.setStore(store);
    const lookup = syncRuntime.listEntryVersionsForPath("note.md", null, 1);
    await syncRuntime.dispose();
    resume.resolve();
    await expect(lookup).rejects.toThrow("disposed");
  });

  it.for(["history", "pull-only"] as const)("rejects %s authorization after store reattachment", async (kind, { store }) => {
    const open = vi.spyOn(SyncRealtimeClient.prototype, "openSession");
    const { syncRuntime } = createTestRuntime(new InMemoryVaultAdapter(), {
      getSyncToken: async () => {
        syncRuntime.detachStore();
        syncRuntime.setStore(store);
        return createToken();
      },
    });
    syncRuntime.setStore(store);
    try {
      const request = kind === "history" ? syncRuntime.listDeletedEntries(null, 1) : syncRuntime.pullOnlyOnce();
      await expect(request).rejects.toThrow("Sync store changed during session.");
      expect(open).not.toHaveBeenCalled();
    } finally {
      open.mockRestore();
      await syncRuntime.dispose();
    }
  });

  it("closes a late auto-sync socket if the store changed during the handshake", async ({ store }) => {
    const session = singlePageSession(0, []);
    const close = vi.spyOn(session, "close");
    const onSyncError = vi.fn();
    const { syncRuntime } = createTestRuntime(new InMemoryVaultAdapter(), { onSyncError });
    syncRuntime.setStore(store);
    const open = vi.spyOn(SyncRealtimeClient.prototype, "openSession").mockImplementationOnce(async () => {
      syncRuntime.detachStore();
      syncRuntime.setStore(store);
      return session;
    });
    try {
      await syncRuntime.startAutoSync();
      expect(close).toHaveBeenCalledOnce();
      expect(onSyncError.mock.calls[0]?.[0]).toEqual(new Error("Sync store changed during connection."));
    } finally {
      open.mockRestore();
      await syncRuntime.dispose();
    }
  });

  it.each(["opening", "hello", "history", "pull-only"])(
    "cancels a pending %s handshake on disposal",
    async (phase) => {
      const store = createTestSyncStore();
      const socket = new MockWebSocket();
      const created = createDeferred();
      const close = vi.spyOn(socket, "close").mockImplementation(() => {});
      const { syncRuntime } = createTestRuntime(new InMemoryVaultAdapter(), {
        createWebSocket: () => { created.resolve(); return socket; },
      });
      syncRuntime.setStore(store);
      const request = phase === "history" ? syncRuntime.listDeletedEntries(null, 1)
        : phase === "pull-only" ? syncRuntime.pullOnlyOnce() : syncRuntime.startAutoSync();
      const settled = Promise.allSettled([request]);
      await created.promise;
      if (phase === "hello") {
        socket.emit("open", undefined);
        await waitForSentMessage(socket, 0);
      }
      const closing = syncRuntime.dispose();
      try {
        expect(close).toHaveBeenCalledOnce();
        await closing;
        const [result] = await settled;
        expect(result.status).toBe(phase === "history" || phase === "pull-only" ? "rejected" : "fulfilled");
      } finally {
        socket.emit("close", { code: 1000, reason: "" });
        await closing;
        await store.close();
      }
    },
  );

  it("waits for a pending scan before releasing content", async ({ store }) => {
    const vault = new InMemoryVaultAdapter();
    vault.seedText("a.md", "hello");
    const started = createDeferred();
    const resume = createDeferred();
    const list = vault.listFiles.bind(vault);
    vi.spyOn(vault, "listFiles").mockImplementationOnce(async () => {
      started.resolve();
      await resume.promise;
      return list();
    });
    const { syncRuntime } = createTestRuntime(vault);
    syncRuntime.setStore(store);
    const scan = syncRuntime.reconcileOnce();
    await started.promise;
    const closing = syncRuntime.dispose();
    expect(syncRuntime.dispose()).toBe(closing);
    const finished = vi.fn();
    void closing.then(finished);
    await nextTask();
    expect(finished).not.toHaveBeenCalled();
    resume.resolve();
    expect((await scan).filesQueuedForUpsert).toBe(1);
    await closing;
    expect(finished).toHaveBeenCalledOnce();
  });

  it("serializes watcher reads, skips stale events and schedules only recorded changes", async ({ store }) => {
    const notify = vi.fn();
    const { syncRuntime, changeSource } = createTestRuntime(new InMemoryVaultAdapter(), { onLocalChangeQueued: notify });
    syncRuntime.setStore(store);
    syncRuntime.registerVaultEvents();
    const events = changeSource.requireContext();
    const started = createDeferred();
    const bytes = createDeferred<Uint8Array>();
    const edit = events.handleLocalChange({
      operation: "modify", path: "note.md",
      file: { readBytes: () => { started.resolve(); return bytes.promise; } },
    });
    await started.promise;
    const connection = new AbortController();
    const staleRead = vi.fn();
    const stale = events.handleLocalChange({
      operation: "modify", path: "stale.md", file: { readBytes: staleRead },
    }, () => !connection.signal.aborted);
    const inspect = vi.fn(async () => "missing" as const);
    const remove = events.handleLocalChange({ operation: "watch", path: "note.md", inspect });
    connection.abort();
    expect(inspect).not.toHaveBeenCalled();
    bytes.resolve(encodeUtf8("edit"));
    expect(await edit).toBe("queued");
    expect(await stale).toBe("ignored");
    expect(staleRead).not.toHaveBeenCalled();
    // The file disappeared before its first upload. No remote delete is needed.
    expect(await remove).toBe("untracked-delete");
    expect(notify).toHaveBeenCalledOnce();
    expect(await store.listDirtyEntries()).toHaveLength(0);
    await syncRuntime.dispose();
  });

  it("records the file returned by a watcher and ignores an empty observation", async ({ store }) => {
    const notify = vi.fn();
    const { syncRuntime, changeSource } = createTestRuntime(new InMemoryVaultAdapter(), { onLocalChangeQueued: notify });
    syncRuntime.setStore(store);
    syncRuntime.registerVaultEvents();
    const events = changeSource.requireContext();
    try {
      await expect(events.handleLocalChange({
        operation: "watch", path: "skipped.md", inspect: async () => null,
      })).resolves.toBe("ignored");
      const bytes = encodeUtf8("from watch");
      await expect(events.handleLocalChange({
        operation: "watch", path: "note.md",
        inspect: async () => ({ readBytes: async () => bytes }),
      })).resolves.toBe("queued");
      expect(notify).toHaveBeenCalledOnce();
      expect(await store.listDirtyEntries()).toMatchObject([{ op: "upsert", hash: await hashBytes(bytes) }]);
    } finally {
      await syncRuntime.dispose();
    }
  });

  it("keeps queued and inspecting watcher events out of a replacement store", async ({ store }) => {
    const replacement = createTestSyncStore();
    const notify = vi.fn();
    const { syncRuntime, changeSource } = createTestRuntime(new InMemoryVaultAdapter(), { onLocalChangeQueued: notify });
    syncRuntime.setStore(store);
    syncRuntime.registerVaultEvents();
    const events = changeSource.requireContext();
    const started = createDeferred();
    const resume = createDeferred();
    const readBytes = vi.fn(async () => encodeUtf8("old vault"));
    try {
      const watching = events.handleLocalChange({
        operation: "watch", path: "old.md",
        inspect: async () => {
          started.resolve();
          await resume.promise;
          return { readBytes };
        },
      });
      await started.promise;
      const queued = events.handleLocalChange({ operation: "modify", path: "queued.md", file: { readBytes } });
      syncRuntime.setStore(replacement);
      const rejected = Promise.all([watching, queued].map(work => expect(work).rejects.toThrow("Sync store changed")));
      resume.resolve();
      await rejected;
      expect(readBytes).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();
      expect(await replacement.listDirtyEntries()).toEqual([]);
    } finally {
      resume.resolve();
      await syncRuntime.dispose();
      await syncRuntime.closeStore();
    }
  });

  it("allows the owner to close the attached store once after shutdown", async ({ store }) => {
    const { syncRuntime } = createTestRuntime(new InMemoryVaultAdapter());
    const close = vi.spyOn(store, "close");
    syncRuntime.setStore(store);
    await syncRuntime.dispose();
    expect(syncRuntime.hasStore()).toBe(true);
    expect(close).not.toHaveBeenCalled();
    await expect(syncRuntime.startAutoSync()).rejects.toThrow("disposed");
    await Promise.all([syncRuntime.closeStore(), syncRuntime.closeStore()]);
    expect(close).toHaveBeenCalledOnce();
    expect(syncRuntime.detachStore()).toBeNull();
    close.mockRestore();
  });

  it("rejects late watcher events after disposal", async () => {
    const { syncRuntime, changeSource } = createTestRuntime(new InMemoryVaultAdapter());
    syncRuntime.registerVaultEvents();
    const events = changeSource.requireContext();
    await syncRuntime.dispose();

    expect(events.hasActiveRemoteVaultSession()).toBe(false);
    const readBytes = vi.fn();
    await expect(events.handleLocalChange({ operation: "modify", path: "late.md", file: { readBytes } }))
      .rejects.toThrow("disposed");
    expect(readBytes).not.toHaveBeenCalled();
  });

  it("shares disposal with reentrant callbacks and rejects new work immediately", async () => {
    let reentrant: Promise<void> | undefined;
    const { syncRuntime } = createTestRuntime(new InMemoryVaultAdapter(), {
      onPresenceSessionReset: () => { reentrant = syncRuntime.dispose(); },
    });
    const closing = syncRuntime.dispose();
    expect(reentrant).toBe(closing);
    await expect(syncRuntime.startAutoSync()).rejects.toThrow("disposed");
    await expect(syncRuntime.pullOnlyOnce()).rejects.toThrow("disposed");
    await expect(syncRuntime.reconcileOnce()).rejects.toThrow("disposed");
    await expect(syncRuntime.reapplyAllowedRemoteVaultConfig()).rejects.toThrow("disposed");
    await closing;
  });

  it("releases owned content even when a shutdown callback fails", async () => {
    const dispose = vi.spyOn(SyncContentRuntime.prototype, "dispose");
    const failure = new Error("reset failed");
    const { syncRuntime } = createTestRuntime(new InMemoryVaultAdapter(), {
      onPresenceSessionReset: () => { throw failure; },
    });
    try {
      await expect(syncRuntime.dispose()).rejects.toBe(failure);
      expect(dispose).toHaveBeenCalledOnce();
    } finally {
      dispose.mockRestore();
    }
  });

  it("disposes its owned content runtime once", async () => {
    const dispose = vi.spyOn(SyncContentRuntime.prototype, "dispose");
    const { syncRuntime } = createTestRuntime(new InMemoryVaultAdapter());
    try {
      await syncRuntime.dispose();
      await syncRuntime.dispose();
      expect(dispose).toHaveBeenCalledTimes(1);
    } finally {
      await syncRuntime.dispose();
      dispose.mockRestore();
    }
  });

  it("leaves a caller-owned runtime usable after SyncRuntime is disposed", async () => {
    const contentRuntime = new SyncContentRuntime();
    const dispose = vi.spyOn(contentRuntime, "dispose");
    const { syncRuntime } = createTestRuntime(new InMemoryVaultAdapter(), { contentRuntime });
    try {
      await syncRuntime.dispose();
      expect(dispose).not.toHaveBeenCalled();
      const bytes = encodeUtf8("still usable");
      await expect(contentRuntime.hash(bytes)).resolves.toBe(await hashBytes(bytes));
    } finally {
      await syncRuntime.dispose();
      await contentRuntime.dispose();
      dispose.mockRestore();
    }
  });

  it("reports offline sync startup failures through status without a notice", async ({ store }) => {
    const vault = new InMemoryVaultAdapter();
    vault.seedText("note.md", "body");
    const setSyncStatus = vi.fn();
    const onSyncError = vi.fn();
    const { syncRuntime } = createTestRuntime(vault, {
      getSyncToken: async () => {
        throw new Error("offline");
      },
      setSyncStatus,
      onSyncError,
    });
    syncRuntime.setStore(store);

    await syncRuntime.startAutoSync();

    expect(setSyncStatus).not.toHaveBeenCalledWith("offline");
    expect(onSyncError).toHaveBeenCalledWith(expect.any(Error), "auto_sync");
    syncRuntime.stopAutoSync();
  });

  it("lists oversized files and incompatible paths without duplicate warnings", async ({ store }) => {
    const vault = new InMemoryVaultAdapter();
    vault.seedText("note.md", "body");
    await queueMutation(store, {
      entryId: "entry-large", path: "Folder/large.md", hash: "hash-large", blobId: "large", mutationId: "large",
      status: "blocked", blockedReason: "file_too_large",
      blockedEncryptedSizeBytes: 12_400_000, blockedMaxFileSizeBytes: 10_000_000,
    });
    await queueMutation(store, {
      entryId: "entry-incompatible-path", path: "Folder/bad:name.md", hash: "hash-incompatible-path",
      blobId: "bad", mutationId: "bad", status: "blocked", blockedReason: "incompatible_path", createdAt: 2,
    });
    // A remote copy and a blocked local mutation at the same path are one warning.
    await applyRemoteState(store, {
      entryId: "entry-incompatible-path",
      path: "Folder/bad:name.md",
      revision: 1,
      blobId: "blob-remote",
      hash: "remote-hash",
      deleted: false,
      updatedAt: 1,
    });
    await applyRemoteState(store, {
      entryId: "remote-only",
      path: "remote:only.md",
      revision: 1,
      blobId: "blob-remote-only",
      hash: "remote-only-hash",
      deleted: false,
      updatedAt: 1,
    });
    const { syncRuntime } = createTestRuntime(vault);
    syncRuntime.setStore(store);

    await expect(syncRuntime.listBlockedSyncFiles()).resolves.toEqual([
      {
        path: "Folder/large.md",
        reason: "file_too_large",
        encryptedSizeBytes: 12_400_000,
        maxFileSizeBytes: 10_000_000,
      },
      {
        path: "Folder/bad:name.md",
        reason: "incompatible_path",
        encryptedSizeBytes: null,
        maxFileSizeBytes: null,
      },
      {
        path: "remote:only.md",
        reason: "incompatible_path",
        encryptedSizeBytes: null,
        maxFileSizeBytes: null,
      },
    ]);
  });

  it("returns no blocked sync files when the store is not initialized", async () => {
    const vault = new InMemoryVaultAdapter();
    vault.seedText("note.md", "body");
    const { syncRuntime } = createTestRuntime(vault);

    await expect(syncRuntime.listBlockedSyncFiles()).resolves.toEqual([]);
  });

  it("uses the configured path policy for presence lookups", () => {
    const vault = new InMemoryVaultAdapter();
    const { syncRuntime } = createTestRuntime(vault, {
      getSyncFileRules: () => ({ ...DEFAULT_SYNC_FILE_RULES, excludedFolders: ["Private"] }),
    });

    expect(syncRuntime.shouldSyncPath("Private/note.md")).toBe(false);
    expect(syncRuntime.shouldSyncPath("Public/note.md")).toBe(true);
  });

  it("flushes a local change only after in-flight mutation work finishes", async () => {
    const firstRead = createDeferred<Uint8Array>();
    const vault = new InMemoryVaultAdapter();
    vault.seedText("note.md", "seed");
    vault.readBytes = async () => await firstRead.promise;
    const store = createTestSyncStore();
    const { syncRuntime, changeSource } = createTestRuntime(vault);
    syncRuntime.setStore(store);
    syncRuntime.registerVaultEvents();
    const context = changeSource.requireContext();
    expect(syncRuntime).toBeInstanceOf(wasmRuntime().SyncRuntime);
    try {
      const edit = context.handleLocalChange({ operation: "modify", path: "note.md", file: { readBytes: () => vault.readBytes("note.md") } });
      const finished = vi.fn();
      const wait = syncRuntime.flushDebouncedPushAndWaitForInFlight().then(finished);
      await nextTask();
      expect(syncRuntime.hasInFlightSyncWork()).toBe(true);
      expect(finished).not.toHaveBeenCalled();

      firstRead.resolve(encodeUtf8("seed"));
      await wait;
      expect(await edit).toBe("queued");
      expect(await syncRuntime.hasPendingMutations()).toBe(true);
      expect(syncRuntime.hasInFlightSyncWork()).toBe(false);
    } finally {
      firstRead.resolve(encodeUtf8("seed"));
      await syncRuntime.dispose();
      await store.close();
    }
  });

  it("serializes change source recording behind an active reconcile", async ({ store }) => {
    const firstRead = createDeferred<Uint8Array>();
    let readCalls = 0;
    const vault = new InMemoryVaultAdapter();
    vault.seedText("note.md", "seed");
    vault.readBytes = async () => {
      readCalls += 1;
      if (readCalls === 1) {
        return await firstRead.promise;
      }

      return encodeUtf8("new");
    };
    const { syncRuntime, changeSource } = createTestRuntime(vault);
    syncRuntime.setStore(store);
    syncRuntime.registerVaultEvents();
    const context = changeSource.requireContext();

    const reconcilePromise = syncRuntime.reconcileOnce();
    await nextTask();
    void context.handleLocalChange({ operation: "modify", path: "note.md", file: { readBytes: () => vault.readBytes("note.md") } });
    await nextTask();

    expect(readCalls).toBe(1);

    firstRead.resolve(encodeUtf8("old"));
    await reconcilePromise;
    await vi.waitFor(async () => {
      expect(readCalls).toBe(2);
      const pending = await store.listDirtyEntries();
      expect(pending).toHaveLength(1);
      expect(pending[0]?.hash).toBe(await hashBytes(encodeUtf8("new")));
    });
  });

  it("releases a failed scan and retries recovery before the next queued scan", async ({ store }) => {
    const order: string[] = [];
    const recoverInterruptedWrites = vi.fn(async () => { order.push("recovered"); })
      .mockRejectedValueOnce(new Error("interrupted"));
    const vault = Object.assign(new InMemoryVaultAdapter(), { recoverInterruptedWrites });
    vi.spyOn(vault, "listFiles").mockImplementation(async () => {
      order.push("listed");
      return [];
    });
    const { syncRuntime } = createTestRuntime(vault, {
      onReconcileStatusChange: active => order.push(active ? "start" : "end"),
    });
    syncRuntime.setStore(store);
    const failed = expect(syncRuntime.reconcileOnce()).rejects.toThrow("interrupted");
    const next = syncRuntime.reconcileOnce();
    expect(order).toEqual(["start", "start"]);
    await failed;
    await next;
    expect(order).toEqual(["start", "start", "end", "recovered", "listed", "end"]);
  });

  it("shares completed recovery until the store is detached", async ({ store }) => {
    const recoverInterruptedWrites = vi.fn(async () => {});
    const vault = Object.assign(new InMemoryVaultAdapter(), { recoverInterruptedWrites });
    const { syncRuntime } = createTestRuntime(vault);
    syncRuntime.setStore(store);
    try {
      await syncRuntime.reconcileOnce();
      await syncRuntime.reconcileOnce();
      expect(recoverInterruptedWrites).toHaveBeenCalledOnce();
      syncRuntime.detachStore();
      syncRuntime.setStore(store);
      await syncRuntime.reconcileOnce();
      expect(recoverInterruptedWrites).toHaveBeenCalledTimes(2);
    } finally {
      syncRuntime.detachStore();
      await syncRuntime.dispose();
    }
  });

  it("reports when reconcile status starts and ends", async ({ store }) => {
    const vault = new InMemoryVaultAdapter();
    vault.seedText("note.md", "body");
    const onReconcileStatusChange = vi.fn();
    const { syncRuntime } = createTestRuntime(vault, { onReconcileStatusChange });
    syncRuntime.setStore(store);

    await syncRuntime.reconcileOnce();

    expect(onReconcileStatusChange.mock.calls).toEqual([[true], [false]]);
  });

  it.each(["rename first", "recovery first"])(
    "keeps the note's identity when a rename follows an interrupted merge (%s)",
    async (order) => {
      const vault = new InMemoryVaultAdapter();
      const store = createTestSyncStore();
      const errors: unknown[] = [];
      const first = createTestRuntime(vault, { onSyncError: error => { errors.push(error); } }).syncRuntime;
      const { syncRuntime, changeSource } = createTestRuntime(vault);
      const open = vi.spyOn(SyncRealtimeClient.prototype, "openSession");
      const download = vi.spyOn(SyncBlobClient.prototype, "downloadBlob");
      const entryId = "note";
      const path = "original.md";
      const base = "Title\n\nParagraph\n";
      const local = "Title\n\nLocal edit\n";
      const remote = "New title\n\nParagraph\n";
      const merged = "New title\n\nLocal edit\n";
      const baseBytes = encodeUtf8(base);
      try {
        await arrangePendingUpsertWithCachedBase(store, {
          entryId, path, baseRevision: 1, baseBlobId: "base", baseHash: await hashBytes(baseBytes),
          baseBytes, localBlobId: "local", localHash: await hashText(local), createdAt: 1,
        });
        vault.seedText(path, local);
        open.mockResolvedValue(await remotePage(1, [{ entryId, revision: 2, blobId: "remote", path, text: remote }]));
        download.mockResolvedValue(await encryptTestBlob("remote", encodeUtf8(remote)));
        failEntryOp(store, "markDirty", new Error("DB write interrupted"));
        first.setStore(store);
        await first.startAutoSync();
        expect(await first.syncNow()).toBe(false);
        expect(errors).toEqual([expect.objectContaining({ message: "DB write interrupted" })]);
        await first.dispose();
        expect(await store.textMerges.listEntryIds()).toEqual([entryId]);
        expect(await vault.readText(path)).toBe(merged);
        await vault.rename(path, "renamed.md");

        syncRuntime.setStore(store);
        syncRuntime.registerVaultEvents();
        const events = changeSource.requireContext();
        if (order === "recovery first") {
          // An unrelated watcher event runs journal recovery before the rename arrives.
          await events.handleLocalChange({ operation: "delete", path: "untracked.md" });
          expect(await store.textMerges.listEntryIds()).toEqual([]);
        }
        const written: string[] = [];
        const transact = store.transactEntries.bind(store);
        vi.spyOn(store, "transactEntries").mockImplementation((reads, decide) =>
          transact(reads, (entries, hashes) => {
            const writes = decide(entries, hashes);
            writes?.put.forEach((record) => { if (record.pendingOp) written.push(record.pendingOp); });
            return writes;
          }));
        await events.handleLocalChange({
          operation: "rename", oldPath: path, path: "renamed.md", fromIncluded: true,
          file: { readBytes: () => vault.readBytes("renamed.md") },
        });
        expect(written).toContain("upsert");
        expect(written).not.toContain("delete");
        expect(await store.listDirtyEntries()).toEqual([
          expect.objectContaining({ entryId, op: "upsert", baseRevision: 2, hash: await hashText(merged) }),
        ]);
        expect(await syncRuntime.getEntryIdForPath("renamed.md")).toBe(entryId);
        expect(await store.textMerges.listEntryIds()).toEqual([]);
      } finally {
        await first.dispose();
        await syncRuntime.dispose();
        open.mockRestore();
        download.mockRestore();
        await store.close();
      }
    },
  );

  it("skips reserved theme files and continues applying other remote settings", async ({ store }) => {
    const vault = new InMemoryVaultAdapter();
    const path = `${CONFIG_DIR}/themes/example/.git/config`;
    vault.seedText(path, "local settings");
    await applyRemoteState(store, {
      entryId: "reserved", path, revision: 2, deleted: true, blobId: null, hash: null, updatedAt: 10,
    });
    const allowed = `${CONFIG_DIR}/snippets/old.css`;
    vault.seedText(allowed, "old");
    await applyRemoteState(store, {
      entryId: "snippet", path: allowed, revision: 2, deleted: true, blobId: null, hash: null, updatedAt: 10,
    });
    const { syncRuntime } = createTestRuntime(vault, {
      getVaultConfigSyncRules: () => ({ ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled: true }),
    });
    syncRuntime.setStore(store);
    try {
      expect(await syncRuntime.reapplyAllowedRemoteVaultConfig()).toBe(1);
      expect(await vault.exists(allowed)).toBe(false);
      expect(await vault.readBytes(path)).toEqual(encodeUtf8("local settings"));
    } finally {
      await syncRuntime.dispose();
    }
  });

  it("reapplies previously skipped remote vault config before reconcile queues local writes", async ({
    store,
  }) => {
    const vault = new InMemoryVaultAdapter();
    const remoteBytes = encodeUtf8('{"theme":"remote"}');
    const remoteHash = await hashBytes(remoteBytes);
    const encryptedBytes = await encryptSyncBlob(TEST_VAULT_KEY, remoteBytes, { blobId: "blob-config" });
    vault.seedText(`${CONFIG_DIR}/app.json`, '{"theme":"local"}');
    await applyRemoteState(store, {
      entryId: "entry-config",
      path: `${CONFIG_DIR}/app.json`,
      revision: 1,
      blobId: "blob-config",
      hash: remoteHash,
      deleted: false,
      updatedAt: 10,
    });
    const { syncRuntime, setHttpHandler } = createTestRuntime(vault, {
      getVaultConfigSyncRules: () => ({ ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled: true }),
      shouldDeferSyncWork: () => false,
    });
    setHttpHandler(async () => ({ status: 200, arrayBuffer: encryptedBytes.slice().buffer }));
    syncRuntime.setStore(store);

    const transact = store.transactEntries.bind(store);
    const commit = vi.spyOn(store, "transactEntries").mockImplementationOnce((reads, decide) =>
      transact(reads, (entries, hashes) => {
        const writes = decide(entries, hashes);
        expect(writes?.put).toEqual([expect.objectContaining({ entryId: "entry-config" })]);
        expect(writes?.blobs).toEqual([expect.objectContaining({
          blobId: "blob-config", hash: remoteHash, encryptedBytes, role: "remote", refEntryId: "entry-config",
        })]);
        return writes;
      }));
    await expect(syncRuntime.reapplyAllowedRemoteVaultConfig()).resolves.toBe(1);
    expect(commit).toHaveBeenCalledTimes(1);
    await syncRuntime.reconcileOnce();

    await expect(vault.readBytes(`${CONFIG_DIR}/app.json`)).resolves.toEqual(remoteBytes);
    await expect(store.listDirtyEntries()).resolves.toEqual([]);
    await expect(store.getEntryById("entry-config")).resolves.toMatchObject({
      entryId: "entry-config",
      path: `${CONFIG_DIR}/app.json`,
      revision: 1,
      blobId: "blob-config",
      hash: remoteHash,
      deleted: false,
    });
  });

  it.for(["missing", "recreated"])("re-enables sync for a %s setting after canceling its deletion", async (state, { store }) => {
    const vault = new InMemoryVaultAdapter();
    const path = `${CONFIG_DIR}/app.json`;
    const bytes = encodeUtf8('{"theme":"remote"}');
    const blobId = "blob-config";
    const encrypted = await encryptSyncBlob(TEST_VAULT_KEY, bytes, { blobId });
    await store.upsertEntry(syncedEntry({
      entryId: "entry-config", path, revision: 1, blobId, hash: await hashBytes(bytes),
    }));
    let enabled = true;
    const { syncRuntime, setHttpHandler } = createTestRuntime(vault, {
      getVaultConfigSyncRules: () => ({ ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled }),
    });
    const recreated = encodeUtf8('{"theme":"local"}');
    setHttpHandler(async () => {
      if (state === "recreated") vault.seedFile(path, recreated);
      return { status: 200, arrayBuffer: encrypted.slice().buffer };
    });
    syncRuntime.setStore(store);
    try {
      expect((await syncRuntime.reconcileOnce()).filesQueuedForDelete).toBe(1);
      enabled = false;
      await syncRuntime.reconcileOnce();
      expect(await store.listDirtyEntries()).toEqual([]);
      enabled = true;
      const applied = await syncRuntime.reapplyAllowedRemoteVaultConfig();
      await syncRuntime.reconcileOnce();
      if (state === "recreated") {
        expect(applied).toBe(0);
        expect(await vault.readBytes(path)).toEqual(recreated);
        expect(await store.listDirtyEntries()).toMatchObject([{
          entryId: "entry-config", op: "upsert", baseRevision: 1, hash: await hashBytes(recreated),
        }]);
      } else {
        expect(applied).toBe(1);
        expect(await vault.readBytes(path)).toEqual(bytes);
        expect(await store.listDirtyEntries()).toEqual([]);
      }
    } finally {
      await syncRuntime.dispose();
    }
  });

  it.for(["private", "Private"])("checks stored folder spelling (%s) for scans and queued edits", async (folder, { store }) => {
    const path = "private/photo.jpg";
    const vault = new InMemoryVaultAdapter();
    vault.seedText(path, "photo");
    const [listed] = await vault.listFiles();
    const lookupFile = vi.fn(async () => ({ ...listed, path: `${folder}/photo.jpg` }));
    const { syncRuntime, changeSource } = createTestRuntime(Object.assign(vault, { lookupFile }), {
      getSyncFileRules: () => ({ ...DEFAULT_SYNC_FILE_RULES, excludedFolders: ["Private"] }),
    });
    const open = vi.spyOn(SyncRealtimeClient.prototype, "openSession").mockResolvedValue(singlePageSession(0, []));
    syncRuntime.setStore(store);
    try {
      const scan = await syncRuntime.reconcileOnce();
      expect(scan.filesQueuedForUpsert).toBe(folder === "Private" ? 0 : 1);
      if (folder === "private") return;

      // A delayed vault event can still queue an upload under the indexed name.
      syncRuntime.registerVaultEvents();
      await changeSource.requireContext().handleLocalChange({ operation: "modify", path, file: { readBytes: async () => encodeUtf8("photo") } });
      expect(await store.listDirtyEntries()).toHaveLength(1);
      const read = vi.spyOn(vault, "readBytes");
      await syncRuntime.startAutoSync();
      expect(await syncRuntime.syncNow()).toBe(true);
      expect(read).not.toHaveBeenCalled();
      await syncRuntime.reconcileOnce();
      expect(await store.listDirtyEntries()).toEqual([]);
    } finally {
      open.mockRestore();
      await syncRuntime.dispose();
    }
  });

  it.for(["rule change", "folder rename"])("replays an excluded alias deletion after a %s", async (change, { store }) => {
    const vault = new InMemoryVaultAdapter();
    const path = "private/photo.jpg";
    const entryId = "photo";
    vault.seedText(path, "photo");
    const [listed] = await vault.listFiles();
    let stored = { ...listed, path: "Private/photo.jpg" };
    const rules = { ...DEFAULT_SYNC_FILE_RULES, excludedFolders: ["Private"] };
    const { syncRuntime } = createTestRuntime(Object.assign(vault, { lookupFile: async () => stored }), {
      getSyncFileRules: () => rules,
    });
    await store.upsertEntry(syncedEntry({ entryId, path, revision: 1, blobId: "base", hash: await hashText("photo") }));
    const deletion = { entryId, path, revision: 2, op: "delete" as const };
    const session = await remotePage(1, [deletion]);
    const open = vi.spyOn(SyncRealtimeClient.prototype, "openSession").mockResolvedValue(session);
    const read = vi.spyOn(vault, "readBytes");
    syncRuntime.setStore(store);
    try {
      syncRuntime.invalidateDeviceFileRules();
      await syncRuntime.reconcileOnce();
      await syncRuntime.startAutoSync();
      expect(await syncRuntime.syncNow()).toBe(true);
      expect(read).not.toHaveBeenCalled();
      expect(await vault.exists(path)).toBe(true);
      expect(await store.deferredFiles.get(entryId)).toMatchObject({ revision: 2 });
      expect(await store.getCursor()).toBe(1);

      if (change === "rule change") {
        rules.excludedFolders = [];
        syncRuntime.invalidateDeviceFileRules();
      } else {
        stored = listed;
      }
      const delta = await remotePage(1, []);
      const replay = await remotePage(1, [deletion]);
      vi.spyOn(session, "listEntryStates").mockImplementationOnce(delta.listEntryStates)
        .mockImplementationOnce(replay.listEntryStates);
      expect(await syncRuntime.syncNow()).toBe(true);
      expect(await store.deferredFiles.list()).toEqual([]);
      expect(await getRemoteStateById(store, entryId)).toMatchObject({ revision: 2, deleted: true });
    } finally {
      open.mockRestore();
      await syncRuntime.dispose();
    }
  });

  it("protects missing files under an excluded folder alias in both directions", async ({ store }) => {
    const path = "private/photo.jpg";
    const vault = Object.assign(new InMemoryVaultAdapter(), {
      lookupFile: async () => null,
      resolvePath: async (name: string) => name.replace(/^private\//, "Private/"),
    });
    const { syncRuntime, setHttpHandler } = createTestRuntime(vault, {
      getSyncFileRules: () => ({ ...DEFAULT_SYNC_FILE_RULES, excludedFolders: ["Private"] }),
    });
    await store.upsertEntry(syncedEntry({ entryId: "photo", path, revision: 1, blobId: "base", hash: "original" }));
    const session = await remotePage(1, [{
      entryId: "new", path: "private/new/photo.jpg", blobId: "new-blob", text: "new",
    }]);
    const open = vi.spyOn(SyncRealtimeClient.prototype, "openSession").mockResolvedValue(session);
    const download = vi.fn(async () => { throw new Error("Unexpected download"); });
    setHttpHandler(download);
    syncRuntime.setStore(store);
    try {
      expect((await syncRuntime.reconcileOnce()).filesQueuedForDelete).toBe(0);
      await syncRuntime.startAutoSync();
      expect(await syncRuntime.syncNow()).toBe(true);
      expect(download).not.toHaveBeenCalled();
      expect(await store.deferredFiles.get("new")).toMatchObject({ revision: 1 });
      expect(await getLocalStateById(store, "photo")).toMatchObject({ path, deleted: false });
    } finally {
      open.mockRestore();
      await syncRuntime.dispose();
    }
  });

  it("stops a setting deletion disabled during the final storage check", async ({ store }) => {
    const path = `${CONFIG_DIR}/app.json`;
    const rules = { ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled: true };
    const lookupFile = vi.fn(async () => null);
    const vault = Object.assign(new InMemoryVaultAdapter(), { lookupFile });
    const { syncRuntime } = createTestRuntime(vault, { getVaultConfigSyncRules: () => rules });
    await store.upsertEntry(syncedEntry({ entryId: "config", path, revision: 1, blobId: "base", hash: "original" }));
    const session = singlePageSession(0, []);
    const commit = vi.spyOn(session, "commitMutations");
    const open = vi.spyOn(SyncRealtimeClient.prototype, "openSession").mockResolvedValue(session);
    syncRuntime.setStore(store);
    try {
      expect((await syncRuntime.reconcileOnce()).filesQueuedForDelete).toBe(1);
      lookupFile.mockImplementationOnce(async () => {
        rules.mainSettings = false;
        return null;
      });
      await syncRuntime.startAutoSync();
      await syncRuntime.syncNow();
      expect(rules.mainSettings).toBe(false);
      expect(commit).not.toHaveBeenCalled();
      await syncRuntime.reconcileOnce();
      expect(await store.listDirtyEntries()).toEqual([]);
      expect(await getRemoteStateById(store, "config")).toMatchObject({ revision: 1, deleted: false });
    } finally {
      open.mockRestore();
      await syncRuntime.dispose();
    }
  });

  it.for(["restart", "connected"])("retries a canceled setting with no new remote changes (%s)", async (mode, { store }) => {
    const vault = new InMemoryVaultAdapter();
    const path = `${CONFIG_DIR}/app.json`;
    const bytes = encodeUtf8('{"theme":"remote"}');
    const blobId = "blob-config";
    const encrypted = await encryptSyncBlob(TEST_VAULT_KEY, bytes, { blobId });
    await store.upsertEntry(syncedEntry({
      entryId: "entry-config", path, revision: 1, blobId, hash: await hashBytes(bytes),
    }));
    let enabled = true;
    const options = { getVaultConfigSyncRules: () => ({ ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled }) };
    let context = createTestRuntime(vault, options);
    const open = vi.spyOn(SyncRealtimeClient.prototype, "openSession").mockResolvedValue(singlePageSession(0, []));
    let attempts = 0;
    const download = async () => {
      if (++attempts === 1) throw new Error("offline");
      return { status: 200, arrayBuffer: encrypted.slice().buffer };
    };
    context.syncRuntime.setStore(store);
    context.setHttpHandler(download);
    try {
      await context.syncRuntime.reconcileOnce();
      enabled = false;
      await context.syncRuntime.reconcileOnce();
      if (mode === "connected") await context.syncRuntime.startAutoSync();
      enabled = true;
      await expect(context.syncRuntime.reapplyAllowedRemoteVaultConfig()).rejects.toThrow();
      if (mode === "restart") {
        await context.syncRuntime.dispose();
        context = createTestRuntime(vault, options);
        context.setHttpHandler(download);
        context.syncRuntime.setStore(store);
        await context.syncRuntime.reconcileOnce();
        await context.syncRuntime.startAutoSync();
      }
      await context.syncRuntime.flushDebouncedPushAndWaitForInFlight();
      expect(attempts).toBe(2);
      expect(await vault.readBytes(path)).toEqual(bytes);
      expect(await store.listDirtyEntries()).toEqual([]);
    } finally {
      open.mockRestore();
      await context.syncRuntime.dispose();
    }
  });

  it("rechecks live config rules before installing verified bytes or caching a merge base", async ({ store }) => {
    const path = `${CONFIG_DIR}/app.json`;
    const vault = new InMemoryVaultAdapter();
    const rules = { ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled: true };
    const bytes = encodeUtf8('{"theme":"remote"}');
    const blobId = "config-rules-change";
    const encrypted = await encryptSyncBlob(TEST_VAULT_KEY, bytes, { blobId });
    await applyRemoteState(store, {
      entryId: "config", path, revision: 1, blobId, hash: await hashBytes(bytes), deleted: false, updatedAt: 10,
    });
    const { syncRuntime, setHttpHandler } = createTestRuntime(vault, { getVaultConfigSyncRules: () => rules });
    syncRuntime.setStore(store);
    let downloads = 0;
    setHttpHandler(async () => {
      if (++downloads === 1) rules.mainSettings = false;
      return { status: 200, arrayBuffer: encrypted.slice().buffer };
    });
    try {
      expect(await syncRuntime.reapplyAllowedRemoteVaultConfig()).toBe(0);
      expect(await vault.exists(path)).toBe(false);
      expect(await store.getBlob(blobId)).toBeNull();
      rules.mainSettings = true;
      expect(await syncRuntime.reapplyAllowedRemoteVaultConfig()).toBe(1);
      expect(await vault.readBytes(path)).toEqual(bytes);
      expect((await store.getBlob(blobId))?.encryptedBytes).toEqual(encrypted);
    } finally {
      await syncRuntime.dispose();
    }
  });

  it("updates stale local vault config when reapplying a newer remote revision", async ({ store }) => {
    const vault = new InMemoryVaultAdapter();
    const localBytes = encodeUtf8('{"theme":"old"}');
    const localHash = await hashBytes(localBytes);
    const remoteBytes = encodeUtf8('{"theme":"new"}');
    const remoteHash = await hashBytes(remoteBytes);
    const encryptedBytes = await encryptSyncBlob(TEST_VAULT_KEY, remoteBytes, { blobId: "blob-config-new" });
    vault.seedFile(`${CONFIG_DIR}/app.json`, localBytes);
    await store.upsertEntry(
      syncedEntry({
        entryId: "entry-config",
        path: `${CONFIG_DIR}/app.json`,
        blobId: "blob-config-old",
        hash: localHash,
        updatedAt: 10,
      }),
    );
    await applyRemoteState(store, {
      entryId: "entry-config",
      path: `${CONFIG_DIR}/app.json`,
      revision: 2,
      blobId: "blob-config-new",
      hash: remoteHash,
      deleted: false,
      updatedAt: 20,
    });
    const { syncRuntime, setHttpHandler } = createTestRuntime(vault, {
      getVaultConfigSyncRules: () => ({ ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled: true }),
    });
    setHttpHandler(async () => ({ status: 200, arrayBuffer: encryptedBytes.slice().buffer }));
    syncRuntime.setStore(store);

    await expect(syncRuntime.reapplyAllowedRemoteVaultConfig()).resolves.toBe(1);

    await expect(vault.readBytes(`${CONFIG_DIR}/app.json`)).resolves.toEqual(remoteBytes);
    await expect(store.getEntryById("entry-config")).resolves.toMatchObject({
      entryId: "entry-config",
      path: `${CONFIG_DIR}/app.json`,
      revision: 2,
      blobId: "blob-config-new",
      hash: remoteHash,
      deleted: false,
    });
  });

  it("does not overwrite pending local vault config when reapplying remote config", async ({ store }) => {
    const vault = new InMemoryVaultAdapter();
    const baseBytes = encodeUtf8('{"theme":"base"}');
    const localBytes = encodeUtf8('{"theme":"local"}');
    const remoteBytes = encodeUtf8('{"theme":"remote"}');
    const baseHash = await hashBytes(baseBytes);
    const localHash = await hashBytes(localBytes);
    const remoteHash = await hashBytes(remoteBytes);
    vault.seedFile(`${CONFIG_DIR}/app.json`, localBytes);
    await store.upsertEntry(
      syncedEntry({
        entryId: "entry-config",
        path: `${CONFIG_DIR}/app.json`,
        blobId: "blob-config-base",
        hash: baseHash,
        updatedAt: 10,
      }),
    );
    await createRecorder(store).edit(`${CONFIG_DIR}/app.json`, localBytes);
    const queued = await getLocalStateById(store, "entry-config");
    if (!queued) throw new Error("Missing local config edit");
    await applyLocalState(store, { ...queued, updatedAt: 11 });
    await applyRemoteState(store, {
      entryId: "entry-config",
      path: `${CONFIG_DIR}/app.json`,
      revision: 2,
      blobId: "blob-config-remote",
      hash: remoteHash,
      deleted: false,
      updatedAt: 20,
    });
    const { syncRuntime } = createTestRuntime(vault, {
      getVaultConfigSyncRules: () => ({ ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled: true }),
    });
    syncRuntime.setStore(store);

    await expect(syncRuntime.reapplyAllowedRemoteVaultConfig()).resolves.toBe(0);

    await expect(vault.readBytes(`${CONFIG_DIR}/app.json`)).resolves.toEqual(localBytes);
    await expect(store.getDirtyEntryMutation("entry-config")).resolves.toMatchObject({
      entryId: "entry-config",
      op: "upsert",
      hash: localHash,
    });
  });
});

async function nextTask(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}
