import {
  SyncContentRuntime,
  createAdaptiveBudget,
  createSyncEngine,
} from "@synch/sync-runtime/testing";
import { formatDiagnosticEvent, type SyncDiagnosticRecord } from "@synch/sync-runtime/diagnostics";
import { testPlatform } from "../support/platform";
import { SyncBlobClient } from "../../src/transport/transfer/blob-client";
import {
  DEFAULT_SYNC_FILE_RULES,
  DEFAULT_VAULT_CONFIG_SYNC_RULES,
} from "@synch/sync-runtime/rules";
import { testSession } from "../support/remote/realtime-session";
import { describe, expect, onTestFinished, vi } from "bun:test";
import { createDeferred } from "../support/clock/deferred";
import { createTestSyncStore } from "../support/memory/in-memory-sync-store";
import { InMemoryVaultAdapter } from "../support/memory/in-memory-vault-adapter";
import { it } from "../support/memory/store-test";
import { createToken, queueMutation, syncedEntry } from "../support/fixtures/sync";
import { encodeUtf8, hashBytes } from "@synch/sync-runtime/content";
import { encryptSyncBlob } from "../support/crypto";
import {
  encryptTestBlob,
  remotePage,
  singlePageSession,
  TEST_VAULT_KEY,
} from "../support/scenarios/pull";
import { SyncRealtimeClient } from "../../src/transport/realtime/client";
import { MockWebSocket, waitForSentMessage } from "../support/remote/socket";
import { CONFIG_DIR, createTestRuntime } from "./runtime-helpers";
import { applyRemoteState } from "../support/entries";

function mockLegacySession() {
  const open = vi
    .spyOn(SyncRealtimeClient.prototype, "openSession")
    .mockImplementation(async () => testSession());
  onTestFinished(() => {
    open.mockRestore();
  });
}

describe("SyncRuntime", () => {
  it("measures scheduled whole-file scans within the mobile cap", async ({ store }) => {
    const vault = Object.assign(new InMemoryVaultAdapter(), {
      blockReader: "snapshot" as const,
      async statFile(path: string) {
        return { size: await vault.getFileSize(path), mtime: 1 };
      },
    });
    for (let i = 0; i < 8; i++) vault.seedText(`note-${i}.md`, "test");
    const oversized = vi.fn(async () => new Uint8Array());
    const listed = await vault.listFiles();
    vi.spyOn(vault, "listFiles").mockResolvedValue([
      ...listed,
      { path: "oversized.md", mtime: 1, size: 2 ** 32, readBytes: oversized },
    ]);
    const byteBudget = createAdaptiveBudget(true, undefined, {}, {});
    byteBudget.tuneLocal(true, true);
    const contentRuntime = new SyncContentRuntime({ byteBudget });
    const { syncRuntime } = createTestRuntime(vault, { contentRuntime });
    try {
      await syncRuntime.attachVault(store, "vault-1");
      syncRuntime.enableAdmissionMetrics();
      expect(await syncRuntime.reconcileOnce()).toMatchObject({
        filesScanned: 9,
        filesQueuedForUpsert: 8,
      });
      const metrics = syncRuntime.admissionMetrics()!;
      expect(metrics.local).toMatchObject({
        scanFiles: 8,
        scanBytes: 32,
        cpuChanges: 0,
        diskChanges: 0,
      });
      expect(metrics.local!.scanReadMs + metrics.local!.scanDigestMs).toBeGreaterThan(0);
      expect(metrics.scheduling).toMatchObject({ peakCpuJobs: 4, peakDiskReads: 4 });
      expect(oversized).not.toHaveBeenCalled();
      expect(metrics.peakChargedBytes).toBe(32); // Four four-byte snapshots plus bridge copies.
      expect(metrics.peakChargedBytes).toBeLessThanOrEqual(byteBudget.limit!);
    } finally {
      await syncRuntime.dispose();
      await contentRuntime.dispose();
      byteBudget.dispose();
    }
  });

  it.for([
    { problem: "no pages", totals: [] },
    { problem: "a missing page", totals: [2] },
    { problem: "an extra page", totals: [1, 1] },
    { problem: "a changing total", totals: [3, 2] },
  ])("rejects a scan with $problem before queuing deletions", async ({ totals }, { store }) => {
    const { syncRuntime } = createTestRuntime(new InMemoryVaultAdapter());
    try {
      await syncRuntime.attachVault(store, "vault-1");
      for (const entryId of ["a", "b"]) {
        await store.upsertEntry(
          syncedEntry({ entryId, path: entryId + ".md", blobId: entryId, hash: entryId }),
        );
      }
      const [rows] = await store.readEntries(["all"]);
      const write = vi.spyOn(store, "transactEntries");
      vi.spyOn(store, "scanEntries").mockImplementationOnce(async (_, visit) => {
        totals.forEach((total, i) => visit(JSON.stringify([rows[i]]), total));
      });
      await expect(syncRuntime.reconcileOnce()).rejects.toThrow("Incomplete sync entry snapshot");
      expect(write).not.toHaveBeenCalled();
      expect(await store.listDirtyEntries()).toEqual([]);
    } finally {
      await syncRuntime.dispose();
    }
  });

  it("discards the whole scan if device rules change between entry pages", async ({ store }) => {
    const vault = new InMemoryVaultAdapter();
    vault.seedText("new.md", "local");
    const { syncRuntime } = createTestRuntime(vault);
    try {
      await syncRuntime.attachVault(store, "vault-1");
      const write = vi.spyOn(store, "transactEntries");
      vi.spyOn(store, "scanEntries").mockImplementationOnce(async (fields, visit) => {
        expect(fields).toBe("reconcile");
        visit(JSON.stringify([{ entryId: "a" }]), 2);
        await Promise.resolve();
        syncRuntime.invalidateDeviceFileRules();
        visit(JSON.stringify([{ entryId: "b" }]), 2);
      });
      await expect(syncRuntime.reconcileOnce()).rejects.toThrow("Device file rules changed");
      expect(write).not.toHaveBeenCalled();
      await expect(syncRuntime.reconcileOnce()).resolves.toMatchObject({ filesQueuedForUpsert: 1 });
    } finally {
      await syncRuntime.dispose();
    }
  });

  it("discards late store reads across reattachment and preserves host errors", async ({
    store,
  }) => {
    const { syncRuntime } = createTestRuntime(new InMemoryVaultAdapter());
    const reattach = async () => {
      await syncRuntime.closeStore();
      await syncRuntime.attachVault(store, "vault-1");
    };
    try {
      expect(await syncRuntime.getEntryIdForPath("\ud800")).toBeNull();
      expect(await syncRuntime.getPathForEntryId("a")).toBeNull();
      expect(await syncRuntime.getPresenceEntryIds(["a.md"])).toEqual([null]);
      expect(await syncRuntime.getPresencePath("a")).toBeNull();
      expect(await syncRuntime.hasPendingMutations()).toBe(false);
      await expect(syncRuntime.readLocalVaultId()).rejects.toThrow(
        "Local sync store is not initialized",
      );
      await syncRuntime.attachVault(store, "vault-1");
      const read = store.readEntries.bind(store);
      const reads = vi.spyOn(store, "readEntries");
      for (const lookup of [
        () => syncRuntime.getEntryIdForPath("a.md"),
        () => syncRuntime.getPathForEntryId("a"),
        () => syncRuntime.getPresenceEntryIds(["a.md", "b.md"]),
        () => syncRuntime.getPresencePath("a"),
        () => syncRuntime.hasPendingMutations(),
      ]) {
        reads.mockImplementationOnce(async (lookups) => {
          const rows = await read(lookups);
          await reattach();
          return rows;
        });
        await expect(lookup()).rejects.toThrow("Sync store changed during session");
      }
      vi.spyOn(store, "readSyncConnection").mockImplementationOnce(async () => {
        await reattach();
        return null;
      });
      await expect(syncRuntime.readLocalVaultId()).rejects.toThrow(
        "Sync store changed during session",
      );
      const failure = new Error("read failed");
      reads.mockImplementationOnce(async () => {
        await reattach();
        throw failure;
      });
      await expect(syncRuntime.hasPendingMutations()).rejects.toBe(failure);
      expect(await syncRuntime.hasPendingMutations()).toBe(false);
    } finally {
      await syncRuntime.dispose();
    }
  });

  it("resolves only eligible presence paths in one ordered read without redirecting invalid Unicode", async ({
    store,
  }) => {
    const { syncRuntime } = createTestRuntime(new InMemoryVaultAdapter(), {
      getSyncFileRules: () => ({ ...DEFAULT_SYNC_FILE_RULES, excludedFolders: ["Private"] }),
    });
    try {
      await syncRuntime.attachVault(store, "vault-1");
      for (const [entryId, path] of [
        ["a", "A.md"],
        ["b", "한글/🌱.md"],
        ["replacement", "�.md"],
        ["private", "Private/Note.md"],
      ]) {
        await store.upsertEntry(syncedEntry({ entryId, path, blobId: null, hash: null }));
      }
      const reads = vi.spyOn(store, "readEntries");
      const excluded = ["Private/Note.md", ".synch/secret.md", ".obsidian/app.json", "\uD800.md"];
      expect(await syncRuntime.getPresenceEntryIds([])).toEqual([]);
      expect(await syncRuntime.getPresenceEntryIds(excluded)).toEqual(excluded.map(() => null));
      expect(reads).not.toHaveBeenCalled();
      const paths = ["한글/🌱.md", "missing.md", "A.md", "한글/🌱.md"];
      expect(await syncRuntime.getPresenceEntryIds([...excluded, ...paths])).toEqual([
        ...excluded.map(() => null),
        "b",
        null,
        "a",
        "b",
      ]);
      expect(reads).toHaveBeenCalledExactlyOnceWith(
        paths.flatMap((path) => [{ localPath: path }, { remotePath: path }]),
      );
      expect(await syncRuntime.getPresencePath("a")).toBe("A.md");
      expect(await syncRuntime.getPresencePath("private")).toBeNull();
    } finally {
      await syncRuntime.dispose();
    }
  });

  it("rechecks presence settings after a store read in either direction", async ({ store }) => {
    let rules = DEFAULT_SYNC_FILE_RULES;
    const { syncRuntime } = createTestRuntime(new InMemoryVaultAdapter(), {
      immutableRuleSnapshots: true,
      getSyncFileRules: () => rules,
    });
    try {
      await syncRuntime.attachVault(store, "vault-1");
      await store.upsertEntry(
        syncedEntry({ entryId: "a", path: "Private/A.md", blobId: null, hash: null }),
      );
      await store.upsertEntry(
        syncedEntry({ entryId: "b", path: "B.md", blobId: null, hash: null }),
      );
      const read = store.readEntries.bind(store);
      vi.spyOn(store, "readEntries").mockImplementation(async (lookups) => {
        const rows = await read(lookups);
        rules = { ...DEFAULT_SYNC_FILE_RULES, excludedFolders: ["Private"] };
        return rows;
      });
      expect(await syncRuntime.getPresenceEntryIds(["Private/A.md", "B.md"])).toEqual([null, "b"]);
      rules = DEFAULT_SYNC_FILE_RULES;
      expect(await syncRuntime.getPresencePath("a")).toBeNull();
    } finally {
      await syncRuntime.dispose();
    }
  });

  it("rejects a presence path if reading settings detaches the store", async ({ store }) => {
    let readSettings: (() => void) | undefined;
    const { syncRuntime } = createTestRuntime(new InMemoryVaultAdapter(), {
      getSyncFileRules: () => {
        readSettings?.();
        return DEFAULT_SYNC_FILE_RULES;
      },
    });
    try {
      await syncRuntime.attachVault(store, "vault-1");
      await store.upsertEntry(
        syncedEntry({ entryId: "a", path: "A.md", blobId: null, hash: null }),
      );
      let closing: Promise<void> | undefined;
      readSettings = () => {
        readSettings = undefined;
        closing = syncRuntime.closeStore();
      };
      await expect(syncRuntime.getPresencePath("a")).rejects.toThrow(
        "Sync store changed during session",
      );
      await closing;
    } finally {
      await syncRuntime.dispose();
    }
  });

  it("isolates unreadable documents and keeps looking after a full page of missing paths", async ({
    store,
  }) => {
    const { syncRuntime } = createTestRuntime(new InMemoryVaultAdapter());
    try {
      await syncRuntime.attachVault(store, "vault-1");
      await store.upsertEntry(
        syncedEntry({ entryId: "note", path: "note.md", blobId: null, hash: null }),
      );
      const read = store.readEntries.bind(store);
      const reads = vi.spyOn(store, "readEntries").mockImplementation(async (lookups) => {
        if (lookups.some((l) => l !== "all" && "localPath" in l && l.localPath === "bad.md")) {
          throw new Error("unreadable");
        }
        return await read(lookups);
      });
      const missing = Array.from({ length: 100 }, (_, i) => `missing-${i}.md`);
      expect(await syncRuntime.getPresenceEntryIds([...missing, "note.md"])).toEqual([
        ...missing.map(() => null),
        "note",
      ]);
      expect(reads).toHaveBeenCalledTimes(2);
      expect(await syncRuntime.getPresenceEntryIds(["bad.md", "note.md"])).toEqual([null, "note"]);
      expect(
        await syncRuntime.getPresenceEntryIds(["note.md", ...missing.slice(1), "bad.md"]),
      ).toEqual(["note", ...missing.map(() => null)]);
    } finally {
      await syncRuntime.dispose();
    }
  });

  it("invokes the JS config reader when both listings supply the same path", async ({ store }) => {
    const vault = new InMemoryVaultAdapter();
    const path = `${CONFIG_DIR}/app.json`;
    const ordinary = vi.fn(async () => encodeUtf8("old"));
    const settings = vi.fn(async () => encodeUtf8("{}"));
    vi.spyOn(vault, "listFiles").mockResolvedValue([
      { path, size: 3, mtime: 1, readBytes: ordinary },
    ]);
    const { syncRuntime } = createTestRuntime(vault, {
      getVaultConfigSyncRules: () => ({ ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled: true }),
      vaultConfigSource: {
        listFiles: async () => [{ path, size: 2, mtime: 2, readBytes: settings }],
      },
    });
    await syncRuntime.attachVault(store, "vault-1");
    try {
      await syncRuntime.reconcileOnce();
      expect(ordinary).not.toHaveBeenCalled();
      expect(settings).toHaveBeenCalledOnce();
    } finally {
      await syncRuntime.dispose();
    }
  });

  it("restores vault progress after a failed scan and preserves the original error", async ({
    store,
  }) => {
    const vault = new InMemoryVaultAdapter();
    const error = new Error("scan failed");
    vi.spyOn(vault, "listFiles").mockRejectedValueOnce(error);
    const setSyncProgress = vi.fn();
    const { syncRuntime } = createTestRuntime(vault, { setSyncProgress });
    await syncRuntime.attachVault(store, "vault-1");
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
    const { syncRuntime } = createTestRuntime(vault);
    await syncRuntime.attachVault(store, "vault-1");
    vi.spyOn(store, "countSyncProgress").mockRejectedValueOnce(new Error("counts unavailable"));
    try {
      await expect(syncRuntime.reconcileOnce()).rejects.toBe(error);
      await expect(syncRuntime.reconcileOnce()).resolves.toMatchObject({ filesScanned: 0 });
    } finally {
      await syncRuntime.dispose();
    }
  });

  it("calls the current callback on the original application object", async () => {
    const app = testPlatform();
    const runtime = createSyncEngine(app);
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

  it("refreshes host progress when a scan callback switches stores during pull", async ({
    store,
  }) => {
    const replacement = createTestSyncStore();
    let switching: Promise<string> | undefined;
    const session = singlePageSession(0, []);
    const open = vi.spyOn(SyncRealtimeClient.prototype, "openSession").mockResolvedValue(session);
    const onSyncError = vi.fn();
    const setSyncProgress = vi.fn();
    const { syncRuntime } = createTestRuntime(new InMemoryVaultAdapter(), {
      onSyncError,
      setSyncProgress,
      onReconcileStatusChange: (active) => {
        if (!active)
          switching ??= syncRuntime
            .closeStore()
            .then(() => syncRuntime.attachVault(replacement, "vault-1"));
      },
    });
    await syncRuntime.attachVault(store, "vault-1");
    try {
      await syncRuntime.startAutoSync();
      syncRuntime.invalidateDeviceFileRules();
      expect(await syncRuntime.syncNow()).toBe(false);
      expect(onSyncError).toHaveBeenCalledExactlyOnceWith(
        new Error("Sync store changed during pull."),
        "auto_sync",
      );
      await switching;
      expect(setSyncProgress).toHaveBeenLastCalledWith(await replacement.countSyncProgress());
      expect(await syncRuntime.syncNow()).toBe(true);
      expect(await store.getCursor()).toBe(0);
    } finally {
      open.mockRestore();
      await syncRuntime.dispose();
      await replacement.close();
    }
  });

  it("reports a store reattached by the JS push token callback", async ({ store }) => {
    const session = singlePageSession(0, []);
    const open = vi.spyOn(SyncRealtimeClient.prototype, "openSession").mockResolvedValue(session);
    const list = vi.spyOn(session, "listEntryStates");
    const commit = vi.spyOn(session, "commitMutations");
    const onSyncError = vi.fn();
    const getSyncToken = vi.fn(async () => createToken());
    const { syncRuntime } = createTestRuntime(new InMemoryVaultAdapter(), {
      getSyncToken,
      onSyncError,
    });
    await syncRuntime.attachVault(store, "vault-1");
    try {
      await syncRuntime.startAutoSync();
      list.mockClear();
      getSyncToken.mockImplementationOnce(async () => {
        await syncRuntime.closeStore();
        await syncRuntime.attachVault(store, "vault-1");
        return createToken();
      });
      syncRuntime.notifyLocalChange();
      await syncRuntime.drain();
      expect(onSyncError).toHaveBeenCalledExactlyOnceWith(
        new Error("Sync store changed during push."),
        "auto_sync",
      );
      expect(list).not.toHaveBeenCalled();
      expect(commit).not.toHaveBeenCalled();
      expect(await syncRuntime.syncNow()).toBe(true);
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
        createWebSocket: () => {
          created.resolve();
          return socket;
        },
      });
      await syncRuntime.attachVault(store, "vault-1");
      const request =
        phase === "history"
          ? syncRuntime.listDeletedEntries(null, 1)
          : phase === "pull-only"
            ? syncRuntime.pullOnlyOnce()
            : syncRuntime.startAutoSync();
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
        expect(result.status).toBe(
          phase === "history" || phase === "pull-only" ? "rejected" : "fulfilled",
        );
      } finally {
        socket.emit("close", { code: 1000, reason: "" });
        await closing;
        await store.close();
      }
    },
  );

  it("serializes watcher reads, skips stale events and schedules only recorded changes", async ({
    store,
  }) => {
    const notify = vi.fn();
    const { syncRuntime, changeSource } = createTestRuntime(new InMemoryVaultAdapter(), {
      onLocalChangeQueued: notify,
    });
    await syncRuntime.attachVault(store, "vault-1");
    syncRuntime.registerVaultEvents();
    const events = changeSource.requireContext();
    const started = createDeferred();
    const bytes = createDeferred<Uint8Array>();
    const edit = events.handleLocalChange({
      operation: "modify",
      path: "note.md",
      file: {
        readBytes: () => {
          started.resolve();
          return bytes.promise;
        },
      },
    });
    await started.promise;
    const connection = new AbortController();
    const staleRead = vi.fn();
    const stale = events.handleLocalChange(
      {
        operation: "modify",
        path: "stale.md",
        file: { readBytes: staleRead },
      },
      () => !connection.signal.aborted,
    );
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

  it("lets a reentrant JS watcher finish inside writeText without reading the file", async ({
    store,
  }) => {
    const path = "note.md";
    const vault = new InMemoryVaultAdapter();
    const { syncRuntime, changeSource } = createTestRuntime(vault);
    const session = await remotePage(1, [
      { entryId: "note", revision: 1, blobId: "blob", path, text: "remote" },
    ]);
    const open = vi.spyOn(SyncRealtimeClient.prototype, "openSession").mockResolvedValue(session);
    const download = vi
      .spyOn(SyncBlobClient.prototype, "downloadBlob")
      .mockResolvedValue(await encryptTestBlob("blob", encodeUtf8("remote")));
    await syncRuntime.attachVault(store, "vault-1");
    syncRuntime.registerVaultEvents();
    const events = changeSource.requireContext();
    const readBytes = vi.fn(() => vault.readBytes(path));
    const notify = () =>
      events.handleLocalChange({ operation: "modify", path, file: { readBytes } });
    const write = vault.writeText.bind(vault);
    const echoes: string[] = [];
    vault.writeText = async (name, body) => {
      await write(name, body);
      echoes.push(await notify());
    };
    try {
      await syncRuntime.startAutoSync();
      await syncRuntime.syncNow();
      expect(echoes).toEqual(["ignored"]);
      expect(readBytes).not.toHaveBeenCalled();
    } finally {
      await syncRuntime.dispose();
      open.mockRestore();
      download.mockRestore();
    }
  });

  it("delivers formatted application and transfer records once, flushing before download", async ({
    store,
  }) => {
    const path = "노트.md";
    const diagnostics = testPlatform().diagnostics;
    const raw = vi.spyOn(diagnostics, "record");
    const records: Omit<SyncDiagnosticRecord, "timestamp">[] = [];
    const order: string[] = [];
    diagnostics.recordFormatted = function (row) {
      expect(this).toBe(diagnostics);
      records.push(row);
      if (row.details.stage === "download") order.push(String(row.details.status));
    };
    diagnostics.flush = async () => {
      order.push("flush");
    };
    const { syncRuntime } = createTestRuntime(new InMemoryVaultAdapter(), { diagnostics });
    const page = await remotePage(1, [
      { entryId: "note", revision: 1, blobId: "blob", path, text: "remote" },
    ]);
    const open = vi.spyOn(SyncRealtimeClient.prototype, "openSession").mockResolvedValue(page);
    const download = vi
      .spyOn(SyncBlobClient.prototype, "downloadBlob")
      .mockImplementation(async () => {
        order.push("read");
        return encryptTestBlob("blob", encodeUtf8("remote"));
      });
    try {
      await syncRuntime.attachVault(store, "vault-1");
      await syncRuntime.startAutoSync();
      expect(await syncRuntime.syncNow()).toBe(true);
      expect(raw).not.toHaveBeenCalled();
      expect(records.some((row) => row.event === "connection_state_changed")).toBe(true);
      expect(order).toEqual(["started", "flush", "read", "completed"]);
      const completed = records.filter((row) => row.event === "file_sync_completed");
      expect(completed).toHaveLength(1);
      expect({ timestamp: "t", ...completed[0] }).toEqual(
        formatDiagnosticEvent(
          {
            type: "file_sync_completed",
            operation: "upsert",
            direction: "download",
            path,
            revision: 1,
          },
          "t",
        ),
      );
    } finally {
      open.mockRestore();
      download.mockRestore();
      await syncRuntime.dispose();
    }
  });

  it("records the file returned by a watcher and ignores an empty observation", async ({
    store,
  }) => {
    const notify = vi.fn();
    const diagnostics = testPlatform().diagnostics;
    const record = vi.spyOn(diagnostics, "record");
    const { syncRuntime, changeSource } = createTestRuntime(new InMemoryVaultAdapter(), {
      diagnostics,
      onLocalChangeQueued: notify,
    });
    await syncRuntime.attachVault(store, "vault-1");
    syncRuntime.registerVaultEvents();
    const events = changeSource.requireContext();
    try {
      await expect(
        events.handleLocalChange({
          operation: "watch",
          path: "skipped.md",
          inspect: async () => null,
        }),
      ).resolves.toBe("ignored");
      const bytes = encodeUtf8("from watch");
      await expect(
        events.handleLocalChange({
          operation: "watch",
          path: "note.md",
          inspect: async () => ({ readBytes: async () => bytes }),
        }),
      ).resolves.toBe("queued");
      expect(record).toHaveBeenCalledWith({
        type: "local_file_queued",
        source: "event",
        operation: "modify",
        path: "note.md",
      });
      expect(notify).toHaveBeenCalledOnce();
      expect(await store.listDirtyEntries()).toMatchObject([
        { op: "upsert", hash: await hashBytes(bytes) },
      ]);
    } finally {
      await syncRuntime.dispose();
    }
  });

  it("rechecks the store after the JS key callback and before recording a delete", async ({
    store,
  }) => {
    const path = "note.md";
    await store.upsertEntry(
      syncedEntry({ entryId: "note", path, revision: 2, blobId: "base", hash: "base" }),
    );
    const key = vi.fn(() => TEST_VAULT_KEY);
    const notify = vi.fn();
    const { syncRuntime, changeSource } = createTestRuntime(new InMemoryVaultAdapter(), {
      getRemoteVaultKey: key,
      onLocalChangeQueued: notify,
    });
    await syncRuntime.attachVault(store, "vault-1");
    syncRuntime.registerVaultEvents();
    // Arm the key callback after journal recovery, when the watcher sees the deletion.
    const remove = (readKey: () => typeof TEST_VAULT_KEY) =>
      changeSource.requireContext().handleLocalChange({
        operation: "watch",
        path,
        inspect: async () => {
          key.mockImplementationOnce(readKey);
          return "missing" as const;
        },
      });
    try {
      const locked = new Error("vault locked");
      await expect(
        remove(() => {
          throw locked;
        }),
      ).rejects.toBe(locked);
      await expect(
        remove(() => {
          void syncRuntime.closeStore();
          return TEST_VAULT_KEY;
        }),
      ).rejects.toThrow("Sync store changed during local work.");
      expect(await store.listDirtyEntries()).toEqual([]);
      expect(notify).not.toHaveBeenCalled();
      await syncRuntime.attachVault(store, "vault-1");
      await expect(remove(() => TEST_VAULT_KEY)).resolves.toBe("queued");
      expect(notify).toHaveBeenCalledOnce();
    } finally {
      await syncRuntime.dispose();
    }
  });

  it("allows the owner to close the attached store once after shutdown", async ({ store }) => {
    const { syncRuntime } = createTestRuntime(new InMemoryVaultAdapter());
    const close = vi.spyOn(store, "close");
    await syncRuntime.attachVault(store, "vault-1");
    await syncRuntime.dispose();
    expect(syncRuntime.hasStore()).toBe(true);
    expect(close).not.toHaveBeenCalled();
    await expect(syncRuntime.startAutoSync()).rejects.toThrow("disposed");
    await Promise.all([syncRuntime.closeStore(), syncRuntime.closeStore()]);
    expect(close).toHaveBeenCalledOnce();
    expect(syncRuntime.hasStore()).toBe(false);
    close.mockRestore();
  });

  it("shares disposal with reentrant callbacks and rejects new work immediately", async () => {
    let reentrant: Promise<void> | undefined;
    const { syncRuntime, changeSource } = createTestRuntime(new InMemoryVaultAdapter(), {
      onPresenceSessionReset: () => {
        reentrant = syncRuntime.dispose();
      },
    });
    syncRuntime.registerVaultEvents();
    const events = changeSource.requireContext();
    const closing = syncRuntime.dispose();
    expect(reentrant).toBe(closing);
    expect(events.hasActiveRemoteVaultSession()).toBe(false);
    const readBytes = vi.fn();
    await expect(
      events.handleLocalChange({ operation: "modify", path: "late.md", file: { readBytes } }),
    ).rejects.toThrow("disposed");
    expect(readBytes).not.toHaveBeenCalled();
    await expect(syncRuntime.startAutoSync()).rejects.toThrow("disposed");
    await expect(syncRuntime.pullOnlyOnce()).rejects.toThrow("disposed");
    await expect(syncRuntime.reconcileOnce()).rejects.toThrow("disposed");
    await expect(syncRuntime.reconcileAfterFileRuleChange()).rejects.toThrow("disposed");
    await closing;
  });

  it("releases owned content even when a shutdown callback fails", async () => {
    const dispose = vi.spyOn(SyncContentRuntime.prototype, "dispose");
    const failure = new Error("reset failed");
    const { syncRuntime } = createTestRuntime(new InMemoryVaultAdapter(), {
      onPresenceSessionReset: () => {
        throw failure;
      },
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

  it("leaves a caller-owned runtime usable after SyncEngine is disposed", async () => {
    const contentRuntime = new SyncContentRuntime();
    const dispose = vi.spyOn(contentRuntime, "dispose");
    const borrow = vi
      .fn((): SyncContentRuntime | undefined => undefined)
      .mockReturnValueOnce(contentRuntime);
    const syncRuntime = createSyncEngine({
      ...testPlatform(),
      get contentRuntime() {
        return borrow();
      },
    });
    try {
      await syncRuntime.dispose();
      expect(borrow).toHaveBeenCalledOnce();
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
    await syncRuntime.attachVault(store, "vault-1");

    await syncRuntime.startAutoSync();

    expect(setSyncStatus).not.toHaveBeenCalledWith("offline");
    expect(onSyncError).toHaveBeenCalledWith(expect.any(Error), "auto_sync");
    syncRuntime.stopAutoSync();
  });

  it("decodes local and remote path warnings", async ({ store }) => {
    const vault = new InMemoryVaultAdapter();
    vault.seedText("note.md", "body");
    await queueMutation(store, {
      entryId: "entry-large",
      path: "Folder/bad:name.md",
      hash: "hash-large",
      blobId: "large",
      mutationId: "large",
      status: "blocked",
      blockedReason: "incompatible_path",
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
    await syncRuntime.attachVault(store, "vault-1");

    await expect(syncRuntime.listBlockedSyncFiles()).resolves.toEqual([
      {
        path: "Folder/bad:name.md",
        reason: "incompatible_path",
      },
      {
        path: "remote:only.md",
        reason: "incompatible_path",
      },
    ]);
  });

  it("returns no blocked sync files when the store is not initialized", async () => {
    const vault = new InMemoryVaultAdapter();
    vault.seedText("note.md", "body");
    const { syncRuntime } = createTestRuntime(vault);

    await expect(syncRuntime.listBlockedSyncFiles()).resolves.toEqual([]);
  });

  it("forwards recovery errors and invokes the host again after reattachment", async ({
    store,
  }) => {
    const failure = new Error("interrupted");
    const recoverInterruptedWrites = vi.fn(async () => {}).mockRejectedValueOnce(failure);
    const vault = Object.assign(new InMemoryVaultAdapter(), { recoverInterruptedWrites });
    const { syncRuntime } = createTestRuntime(vault);
    await syncRuntime.attachVault(store, "vault-1");
    await expect(syncRuntime.reconcileOnce()).rejects.toBe(failure);
    await syncRuntime.reconcileOnce();
    expect(recoverInterruptedWrites).toHaveBeenCalledTimes(2);
    await syncRuntime.closeStore();
    await syncRuntime.attachVault(store, "vault-1");
    await syncRuntime.reconcileOnce();
    expect(recoverInterruptedWrites).toHaveBeenCalledTimes(3);
  });

  it("does not restore configuration after the syncing callback stops the rule update", async ({
    store,
  }) => {
    const vault = new InMemoryVaultAdapter();
    const { syncRuntime } = createTestRuntime(vault, {
      setSyncStatus: (status) => {
        if (status === "syncing") syncRuntime.stopAutoSync();
      },
    });
    try {
      await syncRuntime.attachVault(store, "vault-1");
      const reads = vi.spyOn(store, "readEntries");
      await syncRuntime.reconcileAfterFileRuleChange();
      expect(reads).not.toHaveBeenCalled();
    } finally {
      await syncRuntime.dispose();
    }
  });

  it("retries a settings restore after a bounded download fails, without committing partial state", async ({
    store,
  }) => {
    mockLegacySession();
    const vault = new InMemoryVaultAdapter();
    const path = CONFIG_DIR + "/app.json";
    const bytes = encodeUtf8('{"theme":"remote"}');
    const blobId = "blob-config";
    const hash = await hashBytes(bytes);
    const sealed = await encryptSyncBlob(TEST_VAULT_KEY, bytes, { blobId });
    await applyRemoteState(store, {
      entryId: "entry-config",
      path,
      revision: 1,
      blobId,
      hash,
      deleted: false,
      updatedAt: 10,
    });
    for (const limit of [64, 8 * 1024 ** 2 + 160, 9 * 1024 ** 2]) {
      const byteBudget = createAdaptiveBudget(true, undefined, {}, { bytes: limit });
      const contentRuntime = new SyncContentRuntime({ byteBudget });
      const { syncRuntime, setHttpHandler } = createTestRuntime(vault, {
        contentRuntime,
        getVaultConfigSyncRules: () => ({ ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled: true }),
        onSyncError: (error) => {
          throw error;
        },
      });
      let requests = 0;
      setHttpHandler(async () => {
        requests++;
        return { status: 200, arrayBuffer: sealed.slice().buffer };
      });
      try {
        await syncRuntime.attachVault(store, "vault-1");
        if (limit < 9 * 1024 ** 2) {
          await expect(syncRuntime.reconcileAfterFileRuleChange()).rejects.toThrow(
            limit === 64 ? /Insufficient memory/ : /oversized/,
          );
          expect(requests).toBe(limit === 64 ? 0 : 1);
          expect(await vault.exists(path)).toBe(false);
          expect(await store.getBlob(blobId)).toBeNull();
        } else {
          await syncRuntime.reconcileAfterFileRuleChange();
          expect(await vault.readBytes(path)).toEqual(bytes);
          expect(await store.getBlob(blobId)).not.toBeNull();
        }
      } finally {
        await syncRuntime.dispose();
        await contentRuntime.dispose();
        byteBudget.dispose();
      }
    }
  });

  it("rereads JS config rules after download and commits the entry and ciphertext together", async ({
    store,
  }) => {
    mockLegacySession();
    const vault = new InMemoryVaultAdapter();
    const path = `${CONFIG_DIR}/app.json`;
    const rules = { ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled: true };
    const bytes = encodeUtf8('{"theme":"remote"}');
    const blobId = "blob-config";
    const entryId = "entry-config";
    const hash = await hashBytes(bytes);
    const encryptedBytes = await encryptSyncBlob(TEST_VAULT_KEY, bytes, { blobId });
    await applyRemoteState(store, {
      entryId,
      path,
      revision: 1,
      blobId,
      hash,
      deleted: false,
      updatedAt: 10,
    });
    const { syncRuntime, setHttpHandler } = createTestRuntime(vault, {
      getVaultConfigSyncRules: () => rules,
      onSyncError: (error) => {
        throw error;
      },
    });
    await syncRuntime.attachVault(store, "vault-1");
    let downloads = 0;
    setHttpHandler(async () => {
      if (++downloads === 1) rules.mainSettings = false;
      return { status: 200, arrayBuffer: encryptedBytes.slice().buffer };
    });
    try {
      await syncRuntime.reconcileAfterFileRuleChange();
      expect(await vault.exists(path)).toBe(false);
      expect(await store.getBlob(blobId)).toBeNull();

      rules.mainSettings = true;
      const transact = store.transactEntries.bind(store);
      const commit = vi.spyOn(store, "transactEntries").mockImplementationOnce((reads, decide) =>
        transact(reads, (entries, hashes) => {
          const writes = decide(entries, hashes);
          expect(writes?.put).toEqual([expect.objectContaining({ entryId })]);
          expect(writes?.blobs).toEqual([
            expect.objectContaining({
              blobId,
              hash,
              encryptedBytes,
              role: "remote",
              refEntryId: entryId,
            }),
          ]);
          return writes;
        }),
      );
      await syncRuntime.reconcileAfterFileRuleChange();
      expect(commit).toHaveBeenCalled();
      expect(await vault.readBytes(path)).toEqual(bytes);
      expect((await store.getBlob(blobId))?.encryptedBytes).toEqual(encryptedBytes);
    } finally {
      await syncRuntime.dispose();
    }
  });

  it.for(["lookupFile", "resolvePath"] as const)(
    "uses the host's %s for stored folder spelling",
    async (source, { store }) => {
      const vault = new InMemoryVaultAdapter();
      vault.seedText("private/photo.jpg", "photo");
      const [listed] = await vault.listFiles();
      const stored = "Private/photo.jpg";
      // An explicit resolver takes precedence even when the index still uses the old spelling.
      const adapter = Object.assign(vault, {
        lookupFile: async () => (source === "lookupFile" ? { ...listed, path: stored } : listed),
        resolvePath: source === "resolvePath" ? async () => stored : undefined,
      });
      const { syncRuntime } = createTestRuntime(adapter, {
        getSyncFileRules: () => ({ ...DEFAULT_SYNC_FILE_RULES, excludedFolders: ["Private"] }),
      });
      await syncRuntime.attachVault(store, "vault-1");
      try {
        expect((await syncRuntime.reconcileOnce()).filesQueuedForUpsert).toBe(0);
        expect(await store.listDirtyEntries()).toEqual([]);
      } finally {
        await syncRuntime.dispose();
      }
    },
  );
});
