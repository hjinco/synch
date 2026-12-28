import { SyncRealtimeClient, createRealtimeSession } from "@synch/sync-runtime/testing/integration";
import {
  DEFAULT_SYNC_FILE_RULES,
  DEFAULT_VAULT_CONFIG_SYNC_RULES,
  type SyncFileRules,
} from "@synch/sync-runtime/rules";
import { TFile } from "obsidian";
import { ApiRequestError } from "@synch/sync-client/http";
import { afterEach, describe, expect, it, vi } from "bun:test";

import type { SyncTokenResponse } from "@synch/sync-client/remote";
import { hashBytes } from "@synch/sync-runtime/content";
import { InMemoryVaultAdapter, WasmRuntime } from "@synch/sync-runtime/testing";
import { traceRange } from "@synch/sync-runtime/trace";
import { checkCopy, digest } from "../adapters/replacements/files";
import { TraceDatabase } from "../adapters/trace/database";
import { writerFor } from "../adapters/trace/writer";
import { createDexieSyncStore } from "../adapters/dexie-store";
import { ObsidianSyncVaultAdapter } from "../adapters/vault-adapter";
import { ObsidianVaultConfigSource } from "../adapters/vault-config-source";

import { createTestPlugin } from "../test-support/test-plugin";
import { traceFrames } from "../adapters/__tests__/trace-frames";
import { seedStartupNote } from "./__tests__/startup-note";
import { SyncController } from "./sync-controller";
import { ObsidianSyncDiagnostics } from "../adapters/sync-diagnostics";

const engine = WasmRuntime.prototype;

describe("SyncController", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("preserves access and session methods when wiring the Obsidian host", async () => {
    class VaultSession {
      #key = new Uint8Array(32);
      #token = createToken();
      getRemoteVaultKey() { return this.#key; }
      hasActiveRemoteVaultSession() { return true; }
      getApiBaseUrl() { return "http://127.0.0.1:8787"; }
      async getSyncToken() { return this.#token; }
      invalidateSyncToken() { this.#token = createToken(); }
    }
    const session = new VaultSession();
    const deps = createDeps();
    deps.runtime.access = session;
    deps.runtime.session = session;
    const { start, pull } = mockPeer();
    const controller = new SyncController(deps);
    try {
      await controller.initializeStore("vault-1", new AbortController().signal);
      await controller.ensureAutoSyncState();
      expect(start).toHaveBeenCalledWith(session.getApiBaseUrl(), await session.getSyncToken(), 0);
      await controller.syncNow();
      expect(pull).toHaveBeenCalledOnce();
    } finally {
      await controller.stop();
    }
  });

  it("keeps presence lookups best-effort during store shutdown", async () => {
    const controller = createController();
    const error = new Error("store closed");
    vi.spyOn(engine, "getPresenceEntryIds").mockRejectedValue(error);
    vi.spyOn(engine, "getPresencePath").mockRejectedValue(error);
    try {
      expect(await controller.presence.entryIds(["a.md", "b.md"])).toEqual([null, null]);
      expect(await controller.presence.path("id")).toBeNull();
    } finally {
      await controller.stop();
    }
  });

  it("checks authentication and compatibility before each history operation", async () => {
    let authenticated = false;
    const deps = createDeps({ hasAuthenticatedSession: () => authenticated });
    const mismatch = new Error("incompatible server");
    deps.compatibility.getSyncBlockedMessage = () => "upgrade required";
    deps.compatibility.handleCompatibilityError = error => error === mismatch;
    const controller = new SyncController(deps);
    const list = vi.spyOn(engine, "listEntryVersionsForPath").mockRejectedValue(mismatch);
    const purge = vi.spyOn(engine, "purgeDeletedEntries");
    const { versions, deleted } = controller.history;
    try {
      await expect(versions.list("note.md", { before: null, limit: 25 }))
        .rejects.toThrow("Connect and sign in before viewing version history.");
      expect(list).not.toHaveBeenCalled();
      authenticated = true;
      await expect(versions.list("note.md", { before: null, limit: 25 }))
        .rejects.toMatchObject({ message: "upgrade required", cause: mismatch });
      expect(list).toHaveBeenCalledOnce();
      deps.compatibility.isSyncBlocked = () => true;
      await expect(deleted.purge([{ entryId: "id", revision: 1 }])).rejects.toThrow("upgrade required");
      expect(purge).not.toHaveBeenCalled();
    } finally {
      await controller.stop();
    }
  });

  it.each(["startup", "reload", "read retry", "deleted destination", "reused source"] as const)(
    "preserves the synced entry ID after a rename and edit during %s",
    async (scenario) => {
      const plugin = createTestPlugin();
      const vault = plugin.app.vault;
      const deps = createDeps({ plugin });
      let controller = new SyncController(deps);
      let connection = new AbortController();
      const store = await createDexieSyncStore(plugin);
      try {
        const { file, entry, emit, rename, edit } = await seedStartupNote(plugin, store, deps.runtime.session.getRemoteVaultKey());
        controller.registerVaultEvents();

        if (scenario === "deleted destination") {
          const replaced = Object.assign(new TFile(), { path: "final.md", stat: file.stat });
          await store.upsertEntry({ ...entry, entryId: "removed-note", path: replaced.path, revision: 5 });
          emit("delete", replaced);
        }
        await rename("temporary.md");
        if (scenario === "reused source") {
          const scratch = Object.assign(new TFile(), { path: "original.md", stat: file.stat });
          await vault.adapter.write(scratch.path, "scratch");
          emit("create", scratch);
          await vault.adapter.remove(scratch.path);
          emit("delete", scratch);
        }
        await controller.initializeStore("vault-1", connection.signal);
        await rename("final.md");
        await edit("edited");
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

  it("keeps synced photos omitted by Obsidian and records only confirmed scan deletes", async () => {
    const plugin = createTestPlugin();
    const diagnostics = new ObsidianSyncDiagnostics(plugin);
    diagnostics.setRecording(true);
    const controller = createController({ plugin, diagnostics });
    await controller.initializeStore("vault-1", new AbortController().signal);
    const store = await createDexieSyncStore(plugin);
    try {
      for (let i = 0; i < 8; i++) {
        const path = `Attachments/photo-${i}.jpg`;
        const bytes = Uint8Array.of(255, 216, i);
        await plugin.app.vault.adapter.writeBinary(path, bytes.buffer);
        await store.upsertEntry({
          entryId: `photo-${i}`, path, revision: 3, blobId: `blob-${i}`, hash: await hashBytes(bytes),
          deleted: false, updatedAt: 1, localMtime: null, localSize: null,
        });
      }
      expect(plugin.app.vault.getFiles()).toEqual([]);
      await controller.syncNow();
      expect(await store.listDirtyEntries()).toEqual([]);

      await plugin.app.vault.adapter.remove("Attachments/photo-0.jpg");
      await controller.syncNow();
      expect(await store.listDirtyEntries()).toMatchObject([{ op: "delete", entryId: "photo-0", baseRevision: 3 }]);
      await diagnostics.loadHistory();
      const rows = diagnostics.getSnapshot().records;
      expect(rows.some(row => row.event === "local.write" && row.context?.includes("P"))).toBe(true);
      expect(JSON.stringify(rows)).not.toContain("photo-0.jpg");
    } finally {
      await store.close();
      await diagnostics.close(controller.stop());
    }
  });

  it("publishes the local store only after verifying its remote vault", async () => {
    const controller = createController();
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
    const controller = createController({ plugin, getSyncFileRules: () => rules });
    vi.spyOn(ObsidianSyncVaultAdapter.prototype, "statFile").mockImplementation(async path => {
      const file = (await vault.listFiles()).find(file => file.path === path);
      if (!file) throw new Error("Missing test file");
      return { size: file.size, mtime: file.mtime, ctime: 1 };
    });
    vi.spyOn(ObsidianSyncVaultAdapter.prototype, "listFiles").mockImplementation(async function (this: ObsidianSyncVaultAdapter) {
      return (await vault.listFiles()).filter(file => this.isSyncablePath(file.path));
    });
    const attach = vi.spyOn(engine, "attachVault");
    await controller.initializeStore("vault-1", new AbortController().signal);
    const store = attach.mock.calls[0][0];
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
      await controller.rules.update(async ({ invalidate }) => {
        invalidate();
        rules.excludedFolders = ["Archive"];
        return "changed";
      });
      const replacementHash = await hashBytes(await vault.readBytes(path));
      expect(await store.getEntryByPath(path)).toMatchObject({ entryId: "original", hash: replacementHash });
      expect(await store.listDirtyEntries()).toMatchObject([{ entryId: "original", baseRevision: 1, hash: replacementHash }]);
      expect(await vault.readText(moved)).toBe("original");
      await controller.rules.update(async ({ invalidate }) => {
        invalidate();
        rules.excludedFolders = [];
        return "changed";
      });
      const archived = await store.getEntryByPath(moved);
      expect(archived?.entryId).toBeDefined();
      expect(archived?.entryId).not.toBe("original");
      expect(await store.listDirtyEntries()).toHaveLength(2);
    } finally {
      await controller.stop();
    }
  });

  it("stops periodic sync on a server pause without disconnecting or deleting the store", async () => {
    const scan = vi.spyOn(ObsidianSyncVaultAdapter.prototype, "listFiles").mockRejectedValue(new ApiRequestError(503, "sync_paused", "paused"));
    const stop = vi.spyOn(engine, "stopAutoSync");
    const paused = Promise.withResolvers<void>();
    const onSyncPaused = vi.fn(() => paused.resolve());
    const onRemoteVaultUnavailable = vi.fn();
    const notifyError = vi.fn();
    const controller = createController({ getSyncIntervalMs: () => 1_000, onSyncPaused, onRemoteVaultUnavailable, notifyError });
    mockPeer();
    await controller.initializeStore("vault-1", new AbortController().signal);
    vi.useFakeTimers();
    const startup = controller.ensureAutoSyncState();
    await paused.promise;
    await startup;
    expect(controller.getSyncState()).toBe("server_paused");
    expect(onSyncPaused).toHaveBeenCalledTimes(1);
    expect(notifyError).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(scan).toHaveBeenCalledTimes(1);
    expect(controller.hasStore()).toBe(true);
    expect(onRemoteVaultUnavailable).not.toHaveBeenCalled();
    vi.useRealTimers();
    await controller.stop();
  });

  it("exports a real session without names or contents, including a storage stall and attachment recheck", async () => {
    const plugin = createTestPlugin();
    const storage = plugin.app.vault.adapter;
    const path = "PRIVATE-photo.bin";
    await storage.write(path, "PRIVATE-bytes");
    const stat = storage.stat.bind(storage);
    let clock = 10;
    vi.spyOn(storage, "stat").mockImplementation(async name => {
      const current = await stat(name);
      return current?.type === "file" ? { ...current, ctime: clock++ } : current;
    });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const append = TraceDatabase.prototype.append;
    vi.spyOn(TraceDatabase.prototype, "append").mockImplementationOnce(async function (this: TraceDatabase, generation, chunk) {
      started.resolve();
      await release.promise;
      await append.call(this, generation, chunk);
    });
    const diagnostics = new ObsidianSyncDiagnostics(plugin);
    plugin.app.saveLocalStorage("synch.recordSync", true);
    diagnostics.initialize();
    const { pull } = mockPeer();
    const controller = createController({ plugin, diagnostics });
    try {
      await started.promise;
      const stale = diagnostics.capture()!;
      await controller.initializeStore("PRIVATE-vault", new AbortController().signal);
      stale.issue("hidden_folder_scan", "unexpected");
      const hash = await digest(storage, path);
      await checkCopy(storage);
      await controller.ensureAutoSyncState();
      await controller.syncNow();
      expect(pull).toHaveBeenCalled();
      const pending = await diagnostics.prepareExport();
      const chunks = traceFrames(pending.bytes);
      expect(chunks.filter(chunk => !chunk.durable).length).toBeGreaterThanOrEqual(2);
      expect(pending.sessions).toBe(2);
      expect(traceRange(chunks.at(-1)!.bytes).closed).toBe(false);
      expect(pending.gaps).toBe(0);
      diagnostics.setRecording(false);
      const report = await diagnostics.prepareExport();
      expect(traceRange(traceFrames(report.bytes).at(-1)!.bytes).closed).toBe(true);
      expect(new TextDecoder().decode(report.bytes)).not.toContain("PRIVATE");
      await diagnostics.loadHistory();
      const view = diagnostics.getSnapshot();
      const text = JSON.stringify(view.records);
      expect(text).not.toContain("PRIVATE");
      expect(text).not.toContain("hidden-folder");
      expect(text).not.toContain(hash!);
      const checks = view.records.filter(row => row.event === "local.snapshot");
      expect(checks).toHaveLength(1);
      expect(checks[0].context).toMatch(/^P[0-9]+ attachment creation-time$/);
      expect(view.records.some(row => row.event === "begin")).toBe(true);
    } finally {
      release.resolve();
      await diagnostics.close(controller.stop());
    }
    await writerFor(plugin).idle();
    const restarted = new ObsidianSyncDiagnostics(plugin);
    restarted.initialize();
    await restarted.loadHistory();
    expect(restarted.recording).toBe(false);
    expect(restarted.getSnapshot().records.some(row => row.context?.includes("creation-time"))).toBe(true);
    expect(traceFrames((await restarted.prepareExport()).bytes).every(chunk => chunk.durable)).toBe(true);
    await restarted.close();
  });

  it("reattaches a recording to a fresh epoch when another app clears the vault", async () => {
    const plugin = createTestPlugin();
    const second = createTestPlugin();
    second.app.loadLocalStorage = plugin.app.loadLocalStorage;
    second.app.saveLocalStorage = plugin.app.saveLocalStorage;
    const diagnostics = new ObsidianSyncDiagnostics(plugin);
    const other = new ObsidianSyncDiagnostics(second);
    const controller = createController({ plugin, diagnostics });
    try {
      diagnostics.setRecording(true);
      const stale = diagnostics.capture()!;
      const preview = await diagnostics.prepareExport();
      await other.clear();
      expect(preview.current()).toBe(false);
      expect(diagnostics.recording).toBe(true);
      stale.issue("hidden_folder_scan", "unexpected");
      diagnostics.capture()!.issue("auto_sync", "unexpected");
      await diagnostics.loadHistory();
      const issues = diagnostics.getSnapshot().records.filter(row => row.event === "issue");
      expect(issues.map(row => row.context)).toEqual(["auto-sync unexpected"]);
      expect((await diagnostics.prepareExport()).sessions).toBe(2);
    } finally {
      await other.close();
      await diagnostics.close(controller.stop());
    }
  });

  it("keeps a burst larger than 128 events in the live view without spurious gaps or duplicates", async () => {
    const plugin = createTestPlugin();
    const diagnostics = new ObsidianSyncDiagnostics(plugin);
    const controller = createController({ plugin, diagnostics });
    try {
      diagnostics.setRecording(true);
      const observer = diagnostics.capture()!;
      for (let index = 0; index < 200; index++) {
        observer.snapshot({ type: "file_snapshot_changed", path: "private", stage: "event", check: "missing" });
      }
      await diagnostics.loadHistory();
      const snapshots = () => diagnostics.getSnapshot().records.filter(row => row.event === "local.snapshot");
      expect(snapshots()).toHaveLength(200);
      expect(diagnostics.getSnapshot().partial).toBe(false);
      await diagnostics.prepareExport();
      expect(snapshots()).toHaveLength(200);
    } finally {
      await diagnostics.close(controller.stop());
    }
  });

  it("keeps failure notices and status independent of recording across a live toggle", async () => {
    const plugin = createTestPlugin();
    const diagnostics = new ObsidianSyncDiagnostics(plugin);
    const capture = vi.spyOn(diagnostics, "capture");
    const attach = vi.spyOn(diagnostics, "attachTrace");
    const notifyError = vi.fn();
    vi.spyOn(ObsidianSyncVaultAdapter.prototype, "listFiles").mockRejectedValue(new Error("sync failed"));
    const controller = createController({ plugin, diagnostics, notifyError });
    diagnostics.initialize();
    try {
      await controller.initializeStore("vault-1", new AbortController().signal);
      await controller.syncNow();
      expect(controller.getSyncState()).toBe("attention_needed");
      expect(notifyError).toHaveBeenCalledOnce();
      expect(attach).not.toHaveBeenCalled();
      expect(capture).not.toHaveBeenCalled();
      diagnostics.setRecording(true);
      await controller.syncNow();
      expect(attach).toHaveBeenCalledTimes(1);
      diagnostics.setRecording(false);
      await diagnostics.loadHistory();
      const before = diagnostics.getSnapshot().records;
      expect(before.some(row => row.context?.includes("auto-sync"))).toBe(true);
      expect(JSON.stringify(before)).not.toContain("sync failed");
      await controller.syncNow();
      expect(notifyError).toHaveBeenCalledTimes(3);
      expect(diagnostics.getSnapshot().records).toEqual(before);
    } finally {
      await diagnostics.close(controller.stop());
    }
  });

  it.each(["absent", "throwing"] as const)("still shows rollback and conflict notices with a %s recorder", async mode => {
    const issue = vi.fn(() => { throw new Error("trace full"); });
    const notify = vi.fn();
    const controller = createController({
      notify,
      formatRollbackDetectedNotice: event => `Rollback at ${event.localRevision}`,
      formatSyncConflictNotice: event => `Conflict at ${event.originalPath}`,
      diagnostics: mode === "absent" ? undefined : {
        recording: true,
        onRecordingChange: () => () => {},
        attachTrace: () => () => {},
        capture: () => ({ issue, snapshot() {} }),
      },
    });
    try {
      controller["notifyRollbackDetected"]({ entryId: "private-id", path: "a.md", localRevision: 5, remoteRevision: 2 });
      controller["notifySyncConflict"]({ op: "upsert", originalPath: "a.md", conflictPath: "b.md" });
      expect(notify).toHaveBeenCalledTimes(2);
      expect(notify.mock.calls[0]?.[0]).toBe("Rollback at 5");
      expect(notify.mock.calls[1]?.[0]).toBe("Conflict at a.md");
      if (mode === "throwing") expect(issue).toHaveBeenCalledExactlyOnceWith("auto_sync", "rollback_rejected");
    } finally {
      await controller.stop();
    }
  });

  it("records one classified failure and sends the original error only to the notice", async () => {
    const plugin = createTestPlugin();
    const diagnostics = new ObsidianSyncDiagnostics(plugin);
    diagnostics.setRecording(true);
    const error = new Error("sync failed: private details");
    vi.spyOn(ObsidianSyncVaultAdapter.prototype, "listFiles").mockRejectedValue(error);
    const notifyError = vi.fn();
    const controller = createController({ plugin, diagnostics, notifyError });
    try {
      await controller.initializeStore("vault-1", new AbortController().signal);
      await diagnostics.loadHistory();
      await controller.syncNow();
      expect(controller.getSyncState()).toBe("attention_needed");
      expect(notifyError).toHaveBeenCalledExactlyOnceWith(error, "auto_sync");
      await diagnostics.loadHistory();
      const view = diagnostics.getSnapshot();
      const issues = view.records.filter(row => row.event === "issue");
      expect(issues).toHaveLength(1);
      expect(issues[0].context).toContain("auto-sync");
      expect(JSON.stringify(view.records)).not.toContain(error.message);
      expect(new TextDecoder().decode((await diagnostics.prepareExport()).bytes)).not.toContain("private details");
    } finally {
      await diagnostics.close(controller.stop());
    }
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
      const { start, pull: pullAndPush } = mockPeer();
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
      const { start, pull: sync } = mockPeer();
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
      const attach = vi.spyOn(engine, "attachVault");
      await controller.initializeStore("vault-1", new AbortController().signal);
      const store = attach.mock.calls[0][0];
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
      const { start, pull: sync } = mockPeer();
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
      }
    },
  );

  it("keeps idle polls off the Obsidian index and reconciles new plugin data on the next poll", async () => {
    const deps = createDeps({
      getSyncIntervalMs: () => 180_000,
      getSyncFileRules: () => ({ ...DEFAULT_SYNC_FILE_RULES, includedHiddenFolders: [".assets"] }),
      getVaultConfigSyncRules: () => ({
        ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled: true, communityPluginData: true,
      }),
    });
    const controller = new SyncController(deps);
    const { vault } = deps.plugin.app;
    const folder = `${vault.configDir}/plugins/calendar`;
    await vault.adapter.mkdir(vault.configDir);
    await vault.adapter.mkdir(folder);
    await vault.adapter.mkdir(".assets");
    const scans = vi.spyOn(vault, "getFiles");
    const list = vi.spyOn(vault.adapter, "list");
    mockPeer();
    await controller.initializeStore("vault-1", new AbortController().signal);
    const store = await createDexieSyncStore(deps.plugin);
    try {
      vi.useFakeTimers();
      await controller.ensureAutoSyncState();
      expect(scans).toHaveBeenCalledOnce();
      list.mockClear();
      await vi.advanceTimersByTimeAsync(60_000);
      await controller.waitForInFlightSync(2_000);
      expect(scans).toHaveBeenCalledOnce();
      expect(list.mock.calls.map(([path]) => path)).toEqual([
        ".assets", vault.configDir, `${vault.configDir}/plugins`, folder,
      ]);
      const path = `${folder}/data.json`;
      await vault.adapter.write(path, "{}");
      await vi.advanceTimersByTimeAsync(60_000);
      await controller.waitForInFlightSync(2_000);
      expect(scans).toHaveBeenCalledTimes(2);
      const entry = await store.getEntryByPath(path);
      expect(entry).toMatchObject({ path, hash: await hashBytes(new TextEncoder().encode("{}")) });
      expect(await store.listDirtyEntries()).toMatchObject([{ entryId: entry?.entryId, op: "upsert" }]);
      expect(deps.notifyError).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      await controller.stop();
      await store.close();
    }
  });

  it("stops auto sync and reports paused", () => {
    const stopAutoSync = vi.spyOn(engine, "stopAutoSync").mockImplementation(() => {});
    const controller = createController();

    controller.stopAutoSyncAndMarkPaused();

    expect(stopAutoSync).toHaveBeenCalledTimes(1);
    expect(controller.getSyncState()).toBe("paused");
    expect(controller.getSyncPercent()).toBe(0);
  });

  it("watches storage on startup and clears the reported usage on reset", async () => {
    const { watch } = mockPeer();
    const stop = vi.spyOn(engine, "stopAutoSync");
    const controller = createController();
    try {
      await controller.initializeStore("vault-1", new AbortController().signal);
      await controller.ensureAutoSyncState();
      expect(watch).toHaveBeenCalledOnce();
      expect(controller.getStorageStatus()).toEqual({ storageUsedBytes: 0, storageLimitBytes: 100_000_000 });

      await controller.resetLocalSyncState();
      expect(stop).toHaveBeenCalledOnce();
      expect(controller.getStorageStatus()).toBeNull();
    } finally {
      await controller.stop();
    }
  });

  it("does not watch storage status without an active authenticated vault", async () => {
    const stopAutoSync = vi.spyOn(engine, "stopAutoSync").mockImplementation(() => {});
    const controller = createController({
      hasActiveRemoteVaultSession: () => false,
      hasAuthenticatedSession: () => false,
    });

    await controller.ensureAutoSyncState();

    expect(stopAutoSync).toHaveBeenCalledTimes(1);
    expect(controller.getStorageStatus()).toBeNull();
  });

  it("shows offline instead of not ready when a stored vault cannot activate offline", async () => {
    const notifyError = vi.fn();
    const controller = createController({
      hasActiveRemoteVaultSession: () => false,
      hasConnectedRemoteVault: () => true,
      isOffline: () => true,
      notifyError,
    });

    await controller.ensureAutoSyncState();

    expect(controller.getSyncState()).toBe("offline");
    expect(controller.getSyncPercent()).toBe(0);
    expect(notifyError).not.toHaveBeenCalled();
  });

  it("preserves offline while a stored vault is still inactive", async () => {
    const controller = createController({
      hasActiveRemoteVaultSession: () => false,
      hasConnectedRemoteVault: () => true,
      isOffline: () => false,
    });
    controller.markOffline();

    await controller.ensureAutoSyncState();

    expect(controller.getSyncState()).toBe("offline");
  });

  it("keeps attention needed when an inactive stored vault had a non-offline failure", async () => {
    const controller = createController({
      hasActiveRemoteVaultSession: () => false,
      hasConnectedRemoteVault: () => true,
      isOffline: () => false,
    });
    controller.markOffline();
    controller.markAttentionNeeded();

    await controller.resumeAutoSync();

    expect(controller.getSyncState()).toBe("attention_needed");
  });

  it("does not enqueue a quit wait when nothing is in flight", () => {
    const addPromise = vi.fn();
    const controller = createController();

    expect(controller.hasInFlightSync()).toBe(false);
    controller.queueQuitInFlightSyncWait({ addPromise }, 3_000);

    expect(addPromise).not.toHaveBeenCalled();
  });

  it("enqueues a quit wait while a periodic sync is in flight", async () => {
    mockPeer();
    const flush = vi.spyOn(engine, "drain");
    const sync = Promise.withResolvers<[]>();
    const scanning = Promise.withResolvers<void>();
    const scan = vi.spyOn(ObsidianSyncVaultAdapter.prototype, "listFiles").mockImplementation(() => {
      scanning.resolve();
      return sync.promise;
    });
    const stopAutoSync = vi.spyOn(engine, "stopAutoSync").mockImplementation(() => {});
    const closeStore = vi.spyOn(engine, "closeStore").mockResolvedValue();
    const controller = createController({ getSyncIntervalMs: () => 180_000 });

    await controller.initializeStore("vault-1", new AbortController().signal);
    closeStore.mockClear();
    const started = controller.ensureAutoSyncState();
    await scanning.promise;
    expect(scan).toHaveBeenCalledTimes(1);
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

    sync.resolve([]);
    await expect(queued).resolves.toBeUndefined();
    expect(settled).toBe(true);
    await started;
    expect(stopAutoSync).not.toHaveBeenCalled();
    expect(closeStore).not.toHaveBeenCalled();
    closeStore.mockRestore();
    stopAutoSync.mockRestore();
    await controller.stop();
  });

  it("enqueues a quit wait when the engine has in-flight local work", () => {
    vi.spyOn(engine, "hasInFlightSync").mockReturnValue(true);
    const addPromise = vi.fn();
    const controller = createController();

    expect(controller.hasInFlightSync()).toBe(true);
    controller.queueQuitInFlightSyncWait({ addPromise }, 3_000);

    expect(addPromise).toHaveBeenCalledTimes(1);
  });

  it("resolves in-flight wait when the grace timeout elapses without stopping", async () => {
    vi.useFakeTimers();
    vi.spyOn(engine, "drain").mockImplementation(
      async () => await new Promise<void>(() => {}),
    );
    const stopAutoSync = vi.spyOn(engine, "stopAutoSync").mockImplementation(() => {});
    const closeStore = vi.spyOn(engine, "closeStore").mockResolvedValue();
    const controller = createController();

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
      .spyOn(engine, "listBlockedSyncFiles")
      .mockResolvedValue([
        {
          path: "large.md",
          reason: "incompatible_path",
        },
      ]);
    const controller = createController({ hasActiveRemoteVaultSession: () => false });

    await expect(controller.listBlockedSyncFiles()).resolves.toEqual([]);
    expect(listBlockedSyncFiles).not.toHaveBeenCalled();
  });
});

function mockPeer() {
  const peer = createRealtimeSession({ pages: Array.from({ length: 6 }, () => ({ cursor: 0, commits: [], hasMore: false })) });
  const pull = vi.spyOn(peer, "listEntryStates");
  const watch = vi.spyOn(peer, "watchStorageStatus");
  const start = vi.spyOn(SyncRealtimeClient.prototype, "openSession").mockResolvedValue(peer);
  return { start, pull, watch };
}

function createController(overrides?: Parameters<typeof createDeps>[0]) {
  return new SyncController(createDeps(overrides));
}

type ControllerDeps = ConstructorParameters<typeof SyncController>[0];
type ControllerOverrides = Partial<
  Omit<ControllerDeps, "runtime"> &
  Pick<ControllerDeps["runtime"]["rules"], "getSyncFileRules" | "getVaultConfigSyncRules"> &
  Pick<ControllerDeps["runtime"]["session"], "getSyncIntervalMs" | "hasActiveRemoteVaultSession">
>;

function createDeps({
  getSyncFileRules = () => DEFAULT_SYNC_FILE_RULES,
  getVaultConfigSyncRules = () => DEFAULT_VAULT_CONFIG_SYNC_RULES,
  getSyncIntervalMs = () => 0,
  hasActiveRemoteVaultSession = () => true,
  ...overrides
}: ControllerOverrides = {}): ControllerDeps {
  return {
    plugin: createTestPlugin(),
    runtime: {
      access: {
        getApiBaseUrl: () => "http://127.0.0.1:8787",
        getSyncToken: async () => createToken(),
        invalidateSyncToken: vi.fn(),
      },
      rules: { getSyncFileRules, getVaultConfigSyncRules },
      session: {
        getRemoteVaultKey: () => new Uint8Array(32),
        getSyncIntervalMs,
        hasActiveRemoteVaultSession,
      },
    },
    hasConnectedRemoteVault: () => true,
    hasAuthenticatedSession: () => true,
    compatibility: {
      confirmServer: vi.fn(),
      isSyncBlocked: () => false,
      getSyncBlockedMessage: vi.fn(),
      handleCompatibilityError: () => false,
    },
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
