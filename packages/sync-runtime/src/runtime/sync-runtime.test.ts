import { testPull } from "../test-support/operations";
import { DEFAULT_SYNC_FILE_RULES } from "../rules/file-rules";
import { DEFAULT_VAULT_CONFIG_SYNC_RULES } from "../rules/vault-config-rules";
import { describe, expect, vi } from "vitest";
import { createSyncAccess } from "@synch/sync-transport/access";
import type { HttpRequestInput, HttpResponseLike } from "@synch/sync-transport/http";
import { createDeferred } from "../test-support/clock/deferred";
import { useTestTimers } from "../test-support/clock/timers";
import { createTestSyncStore } from "../test-support/memory/in-memory-sync-store";
import { InMemoryVaultAdapter } from "../test-support/memory/in-memory-vault-adapter";
import { it } from "../test-support/memory/store-test";
import { createToken, queueMutation, syncedEntry } from "../test-support/fixtures/sync";
import { encodeUtf8, hashBytes } from "../content/content";
import { SyncContentRuntime } from "../content/content-runtime";
import { encryptSyncBlob } from "../crypto/crypto";
import { createRecorder } from "./__tests__/event-helpers";
import { InMemorySyncDiagnostics } from "../diagnostics/in-memory";
import {
  arrangePendingUpsertWithCachedBase,
  createBlobClient,
  createCommit,
  encryptRemoteMetadata,
  encryptTestBlob,
  hashText,
  remotePage,
  singlePageSession,
  TEST_VAULT_KEY,
} from "../test-support/scenarios/pull";
import { SyncRealtimeClient } from "../remote/realtime/client";
import { MockWebSocket, waitForSentMessage } from "../remote/realtime/__tests__/helpers";
import { SyncAutoLoop } from "../scheduler/adapter";
import type { SyncChangeSource, SyncChangeSourceContext } from "./change-source";
import { SyncRuntime, type SyncRuntimeDeps } from "./sync-runtime";

const CONFIG_DIR = ".obsidian";

describe("SyncRuntime", () => {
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
    vi.spyOn(store, "getEntryByPath").mockImplementationOnce(async () => {
      await resume.promise;
      return syncedEntry({ entryId: "note", path: "note.md", blobId: "blob", hash: "hash" });
    });
    const { syncRuntime } = createTestRuntime(new InMemoryVaultAdapter());
    syncRuntime.setStore(store);
    const lookup = syncRuntime.listEntryVersionsForPath("note.md", null, 1);
    await syncRuntime.dispose();
    resume.resolve();
    await expect(lookup).rejects.toThrow("disposed");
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
    await store.applyRemoteState({
      entryId: "entry-incompatible-path",
      path: "Folder/bad:name.md",
      revision: 1,
      blobId: "blob-remote",
      hash: "remote-hash",
      deleted: false,
      updatedAt: 1,
    });
    await store.applyRemoteState({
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
    const flush = vi.spyOn(SyncAutoLoop.prototype, "flushDebouncedPush");
    const waitDrain = vi.spyOn(SyncAutoLoop.prototype, "waitForInFlightDrain").mockResolvedValue();

    try {
      void context.handleLocalChange({ operation: "modify", path: "note.md", file: { readBytes: () => vault.readBytes("note.md") } });
      await nextTask();
      expect(syncRuntime.hasInFlightSyncWork()).toBe(true);

      const wait = syncRuntime.flushDebouncedPushAndWaitForInFlight();
      await nextTask();
      expect(flush).not.toHaveBeenCalled();
      expect(waitDrain).not.toHaveBeenCalled();

      firstRead.resolve(encodeUtf8("seed"));
      await wait;
      expect(syncRuntime.hasInFlightSyncWork()).toBe(false);
      expect(flush).toHaveBeenCalledTimes(1);
      expect(waitDrain).toHaveBeenCalledTimes(1);
      expect(flush.mock.invocationCallOrder[0]).toBeLessThan(
        waitDrain.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
      );
    } finally {
      flush.mockRestore();
      waitDrain.mockRestore();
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
      const runtime = new SyncContentRuntime();
      const { syncRuntime, changeSource } = createTestRuntime(vault, { contentRuntime: runtime });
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
        const incoming = { entryId, revision: 2, blobId: "remote" };
        const commit = createCommit({ ...incoming, encryptedMetadata: await encryptRemoteMetadata({
          ...incoming, path, hash: await hashText(remote),
        }) });
        const pull = testPull({
          contentRuntime: runtime, getSyncStore: () => store, getRemoteVaultKey: () => TEST_VAULT_KEY,
          getSyncToken: async () => createToken(), vaultAdapter: vault,
          blobClient: createBlobClient({ blobs: { remote: await encryptTestBlob("remote", encodeUtf8(remote)) } }),
        });
        vi.spyOn(store, "replaceDirtyEntry").mockRejectedValueOnce(new Error("DB write interrupted"));
        const session = singlePageSession(1, [commit]);
        await expect(pull.pullOnce(session)).rejects.toThrow("DB write interrupted");
        expect(await vault.readText(path)).toBe(merged);
        await vault.rename(path, "renamed.md");

        syncRuntime.setStore(store);
        syncRuntime.registerVaultEvents();
        const events = changeSource.requireContext();
        if (order === "recovery first") await pull.recoverPendingWrites();
        const reconcileUpdates = vi.spyOn(store, "applyReconcileEntryUpdates");
        await events.handleLocalChange({
          operation: "rename", oldPath: path, path: "renamed.md", fromIncluded: true,
          file: { readBytes: () => vault.readBytes("renamed.md") },
        });
        const queuedDelete = reconcileUpdates.mock.calls.some(([updates]) =>
          updates.some((update) => update.dirty?.op === "delete"));
        expect(queuedDelete).toBe(false);
        expect(await store.listDirtyEntries()).toEqual([
          expect.objectContaining({ entryId, op: "upsert", baseRevision: 2, hash: await hashText(merged) }),
        ]);
        expect(await syncRuntime.getEntryIdForPath("renamed.md")).toBe(entryId);
        expect(await store.textMerges.listEntryIds()).toEqual([]);
      } finally {
        await syncRuntime.dispose();
        await runtime.dispose();
        await store.close();
      }
    },
  );

  it("skips reserved theme files and continues applying other remote settings", async ({ store }) => {
    const vault = new InMemoryVaultAdapter();
    const path = `${CONFIG_DIR}/themes/example/.git/config`;
    vault.seedText(path, "local settings");
    await store.applyRemoteState({
      entryId: "reserved", path, revision: 2, deleted: true, blobId: null, hash: null, updatedAt: 10,
    });
    const allowed = `${CONFIG_DIR}/snippets/old.css`;
    vault.seedText(allowed, "old");
    await store.applyRemoteState({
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
    await store.applyRemoteState({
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

    await expect(syncRuntime.reapplyAllowedRemoteVaultConfig()).resolves.toBe(1);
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
      expect(await store.getRemoteStateById(entryId)).toMatchObject({ revision: 2, deleted: true });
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
      expect(await store.getLocalStateById("photo")).toMatchObject({ path, deleted: false });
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
      expect(await store.getRemoteStateById("config")).toMatchObject({ revision: 1, deleted: false });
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
    await store.applyRemoteState({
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
    await store.applyRemoteState({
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
    const queued = await store.getLocalStateById("entry-config");
    if (!queued) throw new Error("Missing local config edit");
    await store.applyLocalState({ ...queued, updatedAt: 11 });
    await store.applyRemoteState({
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

function createTestRuntime(
  vault: InMemoryVaultAdapter,
  overrides: Partial<SyncRuntimeDeps> = {},
): TestRuntimeContext {
  let httpHandler: (input: HttpRequestInput) => Promise<HttpResponseLike> = async () => {
    throw new Error("http mock is not configured");
  };
  const changeSource = new TestSyncChangeSource();
  const syncRuntime = new SyncRuntime({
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

async function nextTask(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}
