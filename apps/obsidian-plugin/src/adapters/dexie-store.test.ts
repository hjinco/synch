import {
  checkInterruptedDownload,
  createPullService,
  createVaultAdapter,
  pushWithConcurrentEdit,
  remotePage,
  testScan,
  testSyncStore,
} from "@synch/sync-runtime/testing/integration";
import { hashBytes } from "@synch/sync-runtime/content";
import { createEmptyEntryRecord, SyncContentRuntime } from "@synch/sync-runtime/testing";
import Dexie from "dexie/dist/dexie.mjs";
import { getOrCreateLocalVaultId } from "./dexie-store/local-vault";
import { decryptSyncMetadata, encryptSyncBlob, encryptSyncMetadata } from "@synch/sync-runtime/testing/crypto";
import type { PendingMutationRow, RevisionInfo, SyncEntryRow, TextMergeIntent } from "@synch/sync-runtime/store";
import { SyncDexieDatabase, syncStoreDbName, METADATA_ID } from "./dexie-store/database";
import { describe, expect, it, onTestFinished, vi } from "bun:test";

import { createPlugin, openTestStore } from "./__tests__/dexie-store";

import {
  clearDexieSyncStore,
  createDexieSyncStore,
  readDexieSyncStoreConnection,
} from "./dexie-store";
import { applyLocalState, applyRemoteState, clearDirtyEntryByMutationId, clearRemoteState, deleteEntry, getEntryStateById, getOrCreateEntryId, getRemoteStateById, listEntries, markEntryDirty, replaceDirtyEntry } from "@synch/sync-runtime/testing";

function connection(localVaultId: string, lastPulledCursor = 0) {
  return { localVaultId, remoteVaultId: "remote-vault-1", lastPulledCursor };
}

function storedEntry(entry: Pick<SyncEntryRow, "entryId" | "path" | "revision"> & Partial<SyncEntryRow>): SyncEntryRow {
  return { blobId: null, hash: null, deleted: false, updatedAt: 1, localMtime: null, localSize: null, ...entry };
}

describe("DexieSyncStore", () => {
  it("reads ID groups in a single snapshot with missing and repeated keys", async () => {
    // Dexie binds the native transaction method as it opens the database.
    const transactions = vi.spyOn(IDBDatabase.prototype, "transaction");
    onTestFinished(() => { transactions.mockRestore(); });
    const store = await openTestStore();
    await store.upsertEntry(storedEntry({ entryId: "b", path: "B.md", revision: 1 }));
    await store.upsertEntry(storedEntry({ entryId: "a", path: "A.md", revision: 1 }));
    const ids = ["b", "missing", "a", "b"];
    transactions.mockClear();
    const rows = await store.readEntries(ids.map(id => ({ id })));
    expect(rows.map(group => group.map(row => row.entryId))).toEqual([["b"], [], ["a"], ["b"]]);
    expect(transactions).toHaveBeenCalledOnce();
    transactions.mockClear();
    const mixed = await store.readEntries([
      { id: "b" }, { localPath: "B.md" }, { remotePath: "A.md" }, { id: "missing" },
    ]);
    expect(mixed.map(group => group.map(row => row.entryId))).toEqual([["b"], ["b"], ["a"], []]);
    expect(transactions).toHaveBeenCalledOnce();
  });

  it("preserves path lookup order, misses and duplicates across both unique indexes", async () => {
    const store = await openTestStore();
    await store.upsertEntry(storedEntry({ entryId: "z", path: "한글.md", revision: 1 }));
    await store.upsertEntry(storedEntry({ entryId: "a", path: "A.md", revision: 1 }));
    const lookups = [
      { localPath: "한글.md" }, { remotePath: "missing.md" }, { remotePath: "A.md" },
      { localPath: "A.md" }, { localPath: "한글.md" }, { remotePath: "한글.md" },
    ];
    const rows = await store.readEntries(lookups);
    expect(rows.map(group => group.map(row => row.entryId))).toEqual([["z"], [], ["a"], ["a"], ["z"], ["z"]]);
    expect(await store.readEntries(lookups.filter(row => "localPath" in row))).toEqual([rows[0], rows[3], rows[4]]);
  });

  it("protects a v3 edit base after clearing the remote during a legacy scan", async () => {
    const store = await openTestStore();
    const entryId = "00000000-0000-4000-8000-00000000000b";
    const path = "a.md";
    await store.upsertEntry(storedEntry({ entryId, path, revision: 1, blobId: "old", hash: "legacy" }));
    const v3: RevisionInfo = {
      metadataKeyVersion: 9, contentKeyVersion: 7, length: 6,
      contentRef: { rootKind: "block", rootId: "00000000-0000-4000-8000-000000000002" },
    };
    await applyRemoteState(store, {
      entryId, path, revision: 2, v3, blobId: null, hash: "ab".repeat(32), deleted: false, updatedAt: 2,
    });
    await clearRemoteState(store, entryId);
    const before = await getEntryStateById(store, entryId);
    expect(before).toMatchObject({ base: { v3 }, remote: null, local: { blobId: "old" } });

    const contentRuntime = new SyncContentRuntime();
    onTestFinished(() => contentRuntime.dispose());
    const scan = testScan({
      contentRuntime, getSyncStore: () => store, getRemoteVaultKey: () => new Uint8Array(32),
      scanner: { listFiles: async () => [] },
    });
    await expect(scan.reconcileOnce()).rejects.toThrow("Unresolved local v3 file");
    expect(await getEntryStateById(store, entryId)).toEqual(before);
  });

  it("rejects an ambiguous or null v3 reference in single lookups and scan projections", async () => {
    const store = await openTestStore();
    const db = new SyncDexieDatabase(syncStoreDbName(await store.readLocalVaultId()));
    const contentRuntime = new SyncContentRuntime();
    onTestFinished(async () => { db.close(); await contentRuntime.dispose(); });
    const entryId = "00000000-0000-4000-8000-00000000000b";
    const scan = testScan({
      contentRuntime, getSyncStore: () => store, getRemoteVaultKey: () => new Uint8Array(32),
      scanner: { listFiles: async () => [] },
    });
    const ref = { rootKind: "block", rootId: "00000000-0000-4000-8000-000000000002" };
    for (const key of ["pendingV3", "pendingBaseV3"]) {
      await db.table("entries").put({ ...createEmptyEntryRecord(entryId), [key]: null });
      await expect(scan.reconcileOnce()).rejects.toThrow("Invalid sync entry batch");
    }
    for (const localV3 of [
      null,
      [9, ref, 7, 1],
      { metadataKeyVersion: 9, contentKeyVersion: 7, length: 1, contentRef: { ...ref, blobId: "conflict" } },
    ]) {
      // Simulate an incompatible record written by another version.
      const row = {
        ...createEmptyEntryRecord(entryId), localKnown: true, localPath: "a.md", localDeleted: false,
        localV3, localHash: "ab".repeat(32), localPathKey: "a.md",
      };
      await db.table("entries").put(row);
      await expect(store.getEntryById(entryId)).rejects.toThrow();
      await expect(scan.reconcileOnce()).rejects.toThrow("Invalid sync entry batch");
      expect(await db.table<typeof row>("entries").get(entryId)).toEqual(row);
    }
  });

  it("leaves conflicting or incomplete legacy edit bases untouched", async () => {
    const store = await openTestStore();
    const db = new SyncDexieDatabase(syncStoreDbName(await store.readLocalVaultId()));
    onTestFinished(() => db.close());
    const old = {
      ...createEmptyEntryRecord("note"), dirty: true, pendingMutationId: "edit",
      pendingStatus: "pending", pendingOp: "upsert", pendingEncryptedMetadata: "sealed", pendingCreatedAt: 1,
      baseRevision: 3, baseBlobId: "blob", baseHash: "hash",
      pendingBaseRevision: 3, pendingBaseBlobId: "blob", pendingBaseHash: "hash",
    } as const;
    for (const change of [
      { pendingBaseRevision: 1 }, { pendingBaseRevision: null }, { pendingBaseBlobId: "other" },
      { pendingBaseHash: "other" }, { pendingBaseV3: { metadataKeyVersion: 1 } },
    ]) {
      const row = { ...old, ...change };
      await db.table("entries").put(row);
      await expect(store.getDirtyEntryMutation("note")).rejects.toThrow("inconsistent legacy edit base");
      expect(await db.entries.get("note")).toEqual(row);
    }
    for (const change of [{ dirty: false }, { pendingStatus: null }]) {
      const row = { ...old, ...change };
      await db.table("entries").put(row);
      await expect(store.getDirtyEntryMutation("note")).rejects.toThrow("inconsistent legacy pending status");
      expect(await db.entries.get("note")).toEqual(row);
    }
  });

  it.each(["shared", "shared with dirty", "legacy"])("reopens a %s v3 edit base across key rotation without rewriting v2 records", async format => {
    const plugin = createPlugin();
    const store = await createDexieSyncStore(plugin);
    const entryId = "00000000-0000-4000-8000-00000000000b";
    const baseV3: RevisionInfo = {
      metadataKeyVersion: 8, contentKeyVersion: 5, length: null,
      contentRef: { rootKind: "whole", rootId: "00000000-0000-4000-8000-000000000001" },
    };
    const v3: RevisionInfo = {
      metadataKeyVersion: 9, contentKeyVersion: 7, length: 6,
      contentRef: { rootKind: "block", rootId: "00000000-0000-4000-8000-000000000002" },
    };
    const manifest: RevisionInfo = {
      ...v3, length: 2 ** 40,
      contentRef: { rootKind: "manifest", rootId: "00000000-0000-4000-8000-000000000003" },
    };
    const path = "메모.md";
    const hash = "e92c55209e155763ad2b15f2998589716ed5454160ab813f62b9aab05878d062";
    const legacy = storedEntry({ entryId: "legacy", path: "old.md", revision: 2, blobId: "old", hash: "old-hash" });
    await store.upsertEntry(legacy);
    await store.upsertEntry(storedEntry({ entryId, path, revision: 41, v3: baseV3 }));
    await applyLocalState(store, { entryId, path, v3, hash, blobId: null, deleted: false, updatedAt: 2, localSize: 6, localMtime: 2 });
    const mutation: PendingMutationRow = {
      entryId, mutationId: "00000000-0000-4000-8000-000000000004", op: "upsert", baseRevision: 41,
      v3, baseV3, hash, blobId: null, createdAt: 3,
      encryptedMetadata: JSON.stringify({ version: 2, keyVersion: 9, nonce: "AAAAAAAAAAAAAAAA", ciphertext: "AAAAAAAAAAAAAAAAAAAAAA==" }),
    };
    await markEntryDirty(store, mutation);
    await applyRemoteState(store, { entryId, path: "new.md", revision: 42, hash, v3: manifest, blobId: null, deleted: false, updatedAt: 4 });
    await store.close();

    const db = new SyncDexieDatabase(syncStoreDbName(getOrCreateLocalVaultId(plugin)));
    onTestFinished(() => db.close());
    const stored = await db.entries.get(entryId);
    expect(stored).toMatchObject({ pendingStatus: "pending", baseRevision: 41, baseV3 });
    expect(stored).not.toHaveProperty("dirty");
    for (const key of ["pendingBaseRevision", "pendingBaseV3", "pendingBaseBlobId", "pendingBaseHash"]) {
      expect(stored).not.toHaveProperty(key);
    }
    if (format === "shared with dirty") {
      await db.table("entries").update(entryId, { dirty: true });
    } else if (format === "legacy") {
      // Earlier plugins persisted a separate copy. Property order is irrelevant.
      await db.table("entries").update(entryId, {
        dirty: true, pendingBaseRevision: 41, pendingBaseV3: { contentRef: baseV3.contentRef, ...stored!.baseV3 },
      });
    }
    const reopened = await createDexieSyncStore(plugin);
    onTestFinished(() => reopened.close());
    const installing = (after = "") => reopened.readEntries([{ installing: { after, limit: 1 } }]);
    expect(await installing()).toMatchObject([[{ entryId, remoteRevision: 42 }]]);
    expect(await installing(entryId)).toEqual([[]]);
    expect(await reopened.getEntryById("legacy")).toEqual(legacy);
    expect(await getEntryStateById(reopened, entryId)).toMatchObject({
      remote: { v3: manifest }, base: { path, v3: baseV3 }, local: { v3 }, dirty: mutation,
    });
    expect(await reopened.listDirtyEntries()).toEqual([mutation]);
    await reopened.scanEntries("reconcile", json => {
      const record = JSON.parse(json).find((row: { entryId: string }) => row.entryId === entryId);
      expect(record).toMatchObject({ remoteV3: manifest, localV3: v3, pendingV3: v3, baseV3, baseRevision: 41 });
      expect(record).not.toHaveProperty("pendingBaseV3");
      expect(record).not.toHaveProperty("pendingBaseRevision");
    });
    await expect(markEntryDirty(reopened, { ...mutation, blobId: "ambiguous" })).rejects.toThrow();
    await expect(markEntryDirty(reopened, { ...mutation, v3: { ...v3, metadataKeyVersion: 8 } })).rejects.toThrow();
    expect(await reopened.listDirtyEntries()).toEqual([mutation]);
    if (format === "legacy") {
      expect(await db.entries.get(entryId)).toHaveProperty("pendingBaseRevision", 41);
    }
    const next = { ...mutation, mutationId: crypto.randomUUID() };
    await markEntryDirty(reopened, next);
    expect(await reopened.listDirtyEntries()).toEqual([next]);
    const rewritten = await db.entries.get(entryId);
    expect(rewritten).toHaveProperty("pendingStatus", "pending");
    expect(rewritten).not.toHaveProperty("dirty");
    expect(rewritten).not.toHaveProperty("pendingBaseRevision");
    expect(rewritten).not.toHaveProperty("pendingBaseV3");
    await clearDirtyEntryByMutationId(reopened, next.mutationId);
    const [[cleared]] = await reopened.readEntries([{ id: entryId }]);
    expect(cleared).not.toHaveProperty("pendingV3");
    expect(cleared).not.toHaveProperty("pendingBaseV3");
    expect(cleared.baseV3).toEqual(baseV3);
    await clearRemoteState(reopened, entryId);
    expect(await installing()).toEqual([[]]);
  });

  it("keeps upload parts across reopen and retires them with their pending mutation", async () => {
    const plugin = createPlugin();
    const store = await createDexieSyncStore(plugin);
    const entryId = crypto.randomUUID();
    const mutationId = crypto.randomUUID();
    const hash = "ab".repeat(32);
    const v3: RevisionInfo = {
      metadataKeyVersion: 9, contentKeyVersion: 7, length: 2 ** 24,
      contentRef: { rootKind: "manifest", rootId: crypto.randomUUID() },
    };
    await applyLocalState(store, { entryId, path: "large.bin", v3, hash, blobId: null, deleted: false,
      updatedAt: 2, localSize: v3.length, localMtime: 2 });
    await markEntryDirty(store, {
      entryId, mutationId, op: "upsert", baseRevision: 0, v3, hash, blobId: null, createdAt: 3,
      encryptedMetadata: JSON.stringify({ version: 2, keyVersion: 9, nonce: "AAAAAAAAAAAAAAAA", ciphertext: "AAAAAAAAAAAAAAAAAAAAAA==" }),
    });
    expect(await store.writeUploadPart(entryId, mutationId, "root", null, "plan")).toBe(true);
    expect(await store.writeUploadPart(entryId, mutationId, "cursor", null, "initial")).toBe(true);
    await store.close();
    const reopened = await createDexieSyncStore(plugin);
    onTestFinished(() => reopened.close());
    expect(await reopened.readUploadPart(entryId, mutationId, "root")).toBe("plan");
    const claim = (id: string) => reopened.writeUploadPart(entryId, mutationId, "cursor", "initial", id);
    expect(await Promise.all([claim("a"), claim("b")])).toEqual([true, false]);
    await clearDirtyEntryByMutationId(reopened, mutationId);
    expect(await reopened.readUploadPart(entryId, mutationId, "cursor")).toBeNull();
    expect(await reopened.readUploadPart(entryId, mutationId, "root")).toBeNull();
    expect(await reopened.writeUploadPart(entryId, mutationId, "cursor", null, "late")).toBe(false);
  });

  it("pages a single snapshot in key order and recounts progress across pages", async () => {
    const plugin = createPlugin();
    const db = new SyncDexieDatabase(syncStoreDbName(getOrCreateLocalVaultId(plugin)));
    onTestFinished(() => db.close());
    const ids = Array.from({ length: 1001 }, (_, i) => String(i).padStart(4, "0"));
    const rows = ids.map(entryId => ({
      ...createEmptyEntryRecord(entryId), remoteKnown: true, remoteRevision: 1,
      remoteDeleted: false, remotePath: entryId + ".md", legacy: "unused",
    }));
    await db.entries.bulkPut(rows.reverse());
    const store = await createDexieSyncStore(plugin);
    onTestFinished(() => store.close());
    expect(await store.countSyncProgress()).toEqual({ completedEntries: 1001, totalEntries: 1001 });

    const pages: number[] = [];
    const seen: string[] = [];
    let concurrent: Promise<unknown> | undefined;
    await store.scanEntries("remotePaths", (json, total) => {
      expect(total).toBe(ids.length);
      const page = JSON.parse(json) as { entryId: string; remotePath: string }[];
      expect(page[0]).not.toHaveProperty("legacy");
      expect(page[0]).not.toHaveProperty("pendingEncryptedMetadata");
      pages.push(page.length);
      seen.push(...page.map(row => row.entryId));
      if (pages.length === 1) {
        concurrent = Dexie.ignoreTransaction(() => db.entries.update("1000", { remotePath: "new.md" }));
      }
      if (pages.length === 3) expect(page[0].remotePath).toBe("1000.md");
    });
    await concurrent;
    expect(pages).toEqual([500, 500, 1]);
    expect(seen).toEqual(ids);
    expect((await db.entries.get("1000"))?.remotePath).toBe("new.md");
  });

  it("preserves a visitor failure while the next page is in flight and allows a fresh scan", async () => {
    const store = await openTestStore();
    const db = new SyncDexieDatabase(syncStoreDbName(await store.readLocalVaultId()));
    onTestFinished(() => db.close());
    const rows = Array.from({ length: 501 }, (_, i) => createEmptyEntryRecord(String(i)));
    await db.entries.bulkPut(rows);
    const failure = new Error("invalid scan page");
    const reads = vi.spyOn(IDBObjectStore.prototype, "getAll");
    try {
      const visit = vi.fn(() => {
        expect(reads).toHaveBeenCalledTimes(2);
        throw failure;
      });
      await expect(store.scanEntries("reconcile", visit)).rejects.toBe(failure);
      expect(visit).toHaveBeenCalledOnce();
    } finally {
      reads.mockRestore();
    }
    const pages: number[] = [];
    await store.scanEntries("reconcile", json => { pages.push(JSON.parse(json).length); });
    expect(pages).toEqual([500, 1]);
  });

  it("matches renames and deletions only after every entry page has been decoded", async () => {
    const store = await openTestStore();
    const db = new SyncDexieDatabase(syncStoreDbName(await store.readLocalVaultId()));
    const contentRuntime = new SyncContentRuntime();
    onTestFinished(async () => { db.close(); await contentRuntime.dispose(); });
    const bytes = new TextEncoder().encode("moved");
    const hash = await hashBytes(bytes);
    const key = new Uint8Array(32);
    await store.putBlob({
      blobId: "0000", hash, cachedAt: 1, refEntryId: "0000",
      encryptedBytes: await encryptSyncBlob(key, bytes, { blobId: "0000" }),
    });
    const rows = Array.from({ length: 502 }, (_, i) => {
      const id = String(i).padStart(4, "0");
      const path = id + ".md";
      return {
        ...createEmptyEntryRecord(id), remoteKnown: true, remoteRevision: 2,
        remotePath: path, remotePathKey: path, remoteDeleted: false, remoteBlobId: id, remoteHash: hash,
        localKnown: true, localPath: path, localPathKey: path, localDeleted: false,
        localBlobId: id, localHash: hash, localSize: bytes.length, localMtime: 1.25,
      };
    });
    await db.entries.bulkPut(rows);
    await db.metadata.update(METADATA_ID, { progressSnapshotVersion: undefined });
    expect(await store.countSyncProgress()).toEqual({ completedEntries: 502, totalEntries: 502 });
    const files = rows.slice(1, 501).map(row => ({
      path: row.localPath, size: bytes.length, mtime: 1.25, readBytes: vi.fn(async () => bytes),
    }));
    const scan = testScan({
      contentRuntime, getSyncStore: () => store, getRemoteVaultKey: () => key,
      scanner: { listFiles: async () => [...files, { path: "새 이름.md", mtime: 2, size: bytes.length, readBytes: async () => bytes }] },
    });
    // A malformed path on the last page must not turn a partial view into deletions.
    await db.entries.update("0501", { localPath: "\ud800.md" });
    await expect(scan.reconcileOnce()).rejects.toThrow("Invalid sync entry batch");
    expect(await store.listDirtyEntries()).toEqual([]);
    await db.entries.update("0501", { localPath: "0501.md" });
    await expect(scan.reconcileOnce()).resolves.toEqual({
      filesScanned: 501, filesQueuedForUpsert: 1, filesQueuedForDelete: 1,
    });
    expect(files.every(file => !file.readBytes.mock.calls.length)).toBe(true);
    expect(await store.getEntryByPath("새 이름.md")).toMatchObject({ entryId: "0000" });
    expect(await store.getDirtyEntryMutation("0501")).toMatchObject({ op: "delete", baseRevision: 2 });
  });

  it("records skipped settings revisions without claiming the same unique remote path twice", async () => {
    const store = await openTestStore();
    await store.writeSyncConnection(connection(await store.readLocalVaultId()));
    const path = ".obsidian/app.json";
    const vault = createVaultAdapter({ [path]: "local settings" });
    const session = await remotePage(2, [
      { cursor: 1, entryId: "a", blobId: "first", path, text: "first" },
      { cursor: 2, entryId: "b", blobId: "second", path, text: "second" },
    ]);

    await createPullService(store, vault).pullOnce(session);

    expect(await store.getCursor()).toBe(2);
    expect(await getRemoteStateById(store, "a")).toMatchObject({ path, revision: 1 });
    expect(await getRemoteStateById(store, "b")).toMatchObject({ path: null, revision: 1 });
    expect(vault.text(path)).toBe("local settings");
    expect(vault.writes).toEqual([]);
  });

  it("recovers an interrupted download after reopening IndexedDB", async () => {
    const plugin = createPlugin();
    await checkInterruptedDownload(() => createDexieSyncStore(plugin));
  });

  it("reads existing textMerges records through the file write journal with ciphertext intact", async () => {
    const plugin = createPlugin();
    const db = new SyncDexieDatabase(syncStoreDbName(getOrCreateLocalVaultId(plugin)));
    const ciphertext = Uint8Array.of(0, 1, 255);
    await db.textMerges.put({
      kind: "download", entryId: "file", path: "file.bin", revision: 1, remoteUpdatedAt: 1,
      journalId: "install", createdAt: 1, pendingMutationId: null, source: null,
      target: { blobId: "new", hash: "b", ciphertext },
    });
    db.close();
    const reopened = await createDexieSyncStore(plugin);
    onTestFinished(() => reopened.close());
    expect(await reopened.fileWriteJournal.get("file")).toMatchObject({ target: { ciphertext } });
  });

  it("preserves both sides of concurrent local and remote writes", async () => {
    const store = await openTestStore();
    const entry = { entryId: "note", path: "note.md", deleted: false, updatedAt: 1 };
    const local = { ...entry, hash: "local", blobId: "local", localMtime: 2, localSize: 5 };
    const remote = { ...entry, hash: "remote", blobId: "remote", revision: 1 };
    await Promise.all([applyLocalState(store, local), applyRemoteState(store, remote)]);
    expect(await getEntryStateById(store, entry.entryId)).toMatchObject({ local, remote });
    expect(await store.countSyncProgress()).toEqual({ completedEntries: 1, totalEntries: 1 });
  });

  it("keeps a replacement mutation when an earlier mutation is cleared concurrently", async () => {
    const store = await openTestStore();
    const previous: PendingMutationRow = {
      entryId: "note", mutationId: "previous", op: "delete", baseRevision: 1,
      hash: null, blobId: null, encryptedMetadata: "ciphertext", createdAt: 1,
    };
    await markEntryDirty(store, previous);
    await Promise.all([
      markEntryDirty(store, { ...previous, mutationId: "replacement", createdAt: 2 }),
      clearDirtyEntryByMutationId(store, previous.mutationId),
    ]);
    expect(await store.getDirtyEntryMutation("note")).toMatchObject({ mutationId: "replacement" });
    expect(await store.countSyncProgress()).toEqual({ completedEntries: 0, totalEntries: 1 });
  });

  it("rolls back the remote path change when the deferred marker cannot be stored", async () => {
    const store = await openTestStore();
    const entry = storedEntry({ entryId: "original", path: "a.md", revision: 1 });
    await store.upsertEntry(entry);
    const before = await getEntryStateById(store, entry.entryId);
    // IndexedDB cannot clone a function. Fail the final write after the entry decision.
    const marker = { entryId: entry.entryId, path: "Archive/a.md", revision: 2, invalid: () => {} };
    await expect(store.deferredFiles!.put([marker])).rejects.toMatchObject({ name: "DataCloneError" });
    expect(await getEntryStateById(store, entry.entryId)).toEqual(before);
    expect(await store.deferredFiles!.list()).toEqual([]);
  });

  it("retains a v2 source for verification when v3 defers a path change", async () => {
    const store = await openTestStore();
    const entry = storedEntry({ entryId: "original", path: "a.md", revision: 1 });
    await store.upsertEntry(entry);
    const before = await getEntryStateById(store, entry.entryId);
    const marker = { entryId: entry.entryId, path: "Archive/a.md", revision: 2 };
    await store.deferredFiles!.put([marker], true);
    expect(await getEntryStateById(store, entry.entryId)).toEqual(before);
    expect(await store.deferredFiles!.list()).toEqual([marker]);
  });

  it("releases a deferred move's remote path while preserving an offline local rename", async () => {
    const store = await openTestStore();
    const original = {
      entryId: "original", path: "a.md", revision: 1, blobId: "blob", hash: "hash",
      deleted: false, updatedAt: 1, localMtime: null, localSize: null,
    };
    await store.upsertEntry(original);
    await markEntryDirty(store, {
      entryId: original.entryId, mutationId: "rename", op: "upsert", baseRevision: 1,
      baseBlobId: "blob", baseHash: "hash", blobId: "blob", hash: "hash", createdAt: 2,
      encryptedMetadata: await encryptSyncMetadata(new Uint8Array(32), { path: "b.md", hash: "hash" }, {
        entryId: original.entryId, revision: 2, op: "upsert", blobId: "blob",
      }),
    });
    await applyLocalState(store, { ...original, path: "b.md" });
    const before = await getEntryStateById(store, original.entryId);
    const marker = { entryId: original.entryId, path: "Archive/a.md", revision: 2 };
    await store.deferredFiles?.put([marker]);
    await store.upsertEntry({ ...original, entryId: "replacement" });
    expect(await store.getEntryByPath("a.md")).toMatchObject({ entryId: "replacement" });
    expect(await store.getEntryByPath("b.md")).toMatchObject({ entryId: "original" });
    expect(await getEntryStateById(store, original.entryId)).toMatchObject({
      base: before?.base, local: before?.local, dirty: before?.dirty, remote: { revision: 1 },
    });
    expect(await store.deferredFiles?.get(original.entryId)).toEqual(marker);
  });

  it("indexes unfinished v3 installations on upgrade without claiming v2 or completed entries", async () => {
    const plugin = createPlugin();
    const name = syncStoreDbName(getOrCreateLocalVaultId(plugin));
    const old = new Dexie(name);
    old.version(6).stores({
      entries: "&entryId,&remotePathKey,&localPathKey,pendingStatus,pendingMutationId,[pendingStatus+pendingCreatedAt+entryId]",
      metadata: "&id", blobs: "&blobId", deferredFiles: "&entryId", textMerges: "&entryId",
      planObjects: "[plan+id],[plan+fingerprint],expiresAt", uploadParts: "[entryId+mutation+part]",
    });
    const entryId = "00000000-0000-4000-8000-00000000000b";
    const pending = {
      ...createEmptyEntryRecord(entryId), remoteKnown: true, remoteRevision: 3, remoteDeleted: true,
      remoteV3: { metadataKeyVersion: 1, contentKeyVersion: null, length: null, contentRef: null },
    };
    await old.table("entries").bulkPut([
      pending, { ...pending, entryId: "complete", baseRevision: 3 },
      { ...pending, entryId: "v2", remoteV3: null },
    ]);
    old.close();
    const db = new SyncDexieDatabase(name);
    onTestFinished(() => db.close());
    expect(await db.entries.orderBy("installingId").primaryKeys()).toEqual([entryId]);
  });

  it("requeues legacy size blocks on upgrade while preserving incompatible paths", async () => {
    const plugin = createPlugin();
    const name = syncStoreDbName(getOrCreateLocalVaultId(plugin));
    const old = new Dexie(name);
    old.version(8).stores({
      entries: "&entryId,&remotePathKey,&localPathKey,pendingMutationId,[pendingStatus+pendingCreatedAt+entryId],installingId",
    });
    const reasons = [null, "file_too_large", "incompatible_path"];
    await old.table("entries").bulkPut(reasons.map((pendingBlockedReason, index) => ({
      ...createEmptyEntryRecord(String(index)), dirty: true, pendingMutationId: "edit-" + index,
      pendingOp: "upsert", pendingStatus: "blocked", pendingBlockedReason,
      pendingEncryptedMetadata: "ciphertext", pendingCreatedAt: index, baseRevision: 1, pendingBaseRevision: 1,
      pendingBlockedEncryptedSizeBytes: 100, pendingBlockedMaxFileSizeBytes: 50,
    })));
    old.close();

    const db = new SyncDexieDatabase(name);
    try {
      const rows = await db.entries.toArray();
      expect(rows.map(row => row.pendingStatus)).toEqual(["pending", "pending", "blocked"]);
      expect(rows.map(row => row.pendingBlockedReason)).toEqual([null, null, "incompatible_path"]);
      expect(rows.map(row => row.pendingMutationId)).toEqual(["edit-0", "edit-1", "edit-2"]);
      for (const row of rows.slice(0, 2)) {
        expect(row.pendingEncryptedMetadata).toBe("ciphertext");
        expect(row).not.toHaveProperty("pendingBlockedMaxFileSizeBytes");
        expect(row).not.toHaveProperty("pendingBlockedEncryptedSizeBytes");
      }
    } finally {
      await db.delete();
    }
  });

  it("preserves the v1 checkpoint and persists deferred files independently of applied revisions", async () => {
    const plugin = createPlugin();
    const old = new Dexie(syncStoreDbName(getOrCreateLocalVaultId(plugin)));
    old.version(1).stores({
      metadata: "&id", entries: "&entryId,&remotePathKey,&localPathKey,dirty,pendingStatus,pendingMutationId,[dirty+pendingCreatedAt+entryId],[pendingStatus+pendingCreatedAt+entryId]",
      blobs: "&blobId,hash,role,refEntryId,cachedAt",
    });
    await old.table("metadata").put({
      id: METADATA_ID, remoteVaultId: "remote", lastPulledCursor: 12,
      progressCompletedEntries: 0, progressTotalEntries: 0,
    });
    const blob = { blobId: "base", hash: "hash", encryptedBytes: new Uint8Array([3, 2, 1]), cachedAt: 1 };
    await old.table("blobs").put({ ...blob, role: "base", refEntryId: "note" });
    await old.table("entries").put({
      ...createEmptyEntryRecord("note"), dirty: true, pendingMutationId: "edit", pendingOp: "delete",
      pendingStatus: "blocked", baseRevision: 1, pendingBaseRevision: 1,
      pendingCreatedAt: 2, pendingEncryptedMetadata: "ciphertext",
    });
    old.close();

    const store = await createDexieSyncStore(plugin);
    expect(await store.getCursor()).toBe(12);
    expect(await store.countSyncProgress()).toEqual({ completedEntries: 0, totalEntries: 1 });
    expect(await store.getBlob(blob.blobId)).toEqual(blob);
    expect(await store.listDirtyEntries()).toMatchObject([{ mutationId: "edit" }]);
    const file = { entryId: "pdf", path: "report.pdf", revision: 3 };
    await store.deferredFiles?.put([file]);
    await store.close();
    const reopened = await createDexieSyncStore(plugin);
    expect(await reopened.deferredFiles?.list()).toEqual([file]);
    expect(await getRemoteStateById(reopened, "pdf")).toBeNull();
    await reopened.deferredFiles?.remove(["pdf"]);
    expect(await reopened.deferredFiles?.list()).toEqual([]);
    await reopened.close();
  });

  it("reopens an interrupted text merge with the same upload identity", async () => {
    const plugin = createPlugin();
    let store = await createDexieSyncStore(plugin);
    const intent: TextMergeIntent = {
      entryId: "note", path: "note.md", sourceHash: "local-hash", sourceMutationId: "original",
      installed: true, staged: { sourceBlobId: "backup", sourceCiphertext: "c291cmNl", mergedCiphertext: "bWVyZ2Vk" },
      remoteUpdatedAt: 3,
      mutation: {
        entryId: "note", mutationId: "rebased", op: "upsert", baseRevision: 3,
        baseBlobId: "remote", baseHash: "remote-hash", blobId: "local", hash: "merged-hash",
        encryptedMetadata: "encrypted-metadata", createdAt: 4,
      },
    };
    await store.fileWriteJournal.put(intent);
    await store.close();
    store = await createDexieSyncStore(plugin);
    expect(await store.fileWriteJournal.listEntryIds()).toEqual([intent.entryId]);
    expect(await store.fileWriteJournal.get(intent.entryId)).toEqual(intent);
    await store.fileWriteJournal.remove(intent.entryId);
    expect(await store.fileWriteJournal.listEntryIds()).toEqual([]);
    await store.close();
  });

  it("creates and persists entry ids by path", async () => {
    const plugin = createPlugin();

    const firstStore = await createDexieSyncStore(plugin);
    const firstEntryId = await getOrCreateEntryId(firstStore, "Notes/alpha.md");
    await firstStore.upsertEntry(storedEntry({
      entryId: firstEntryId, path: "Notes/alpha.md", revision: 0,
      blobId: "blob-alpha", hash: "hash-alpha",
    }));
    const repeatedEntryId = await getOrCreateEntryId(firstStore, "Notes/alpha.md");

    expect(repeatedEntryId).toBe(firstEntryId);
    await firstStore.close();

    const reopenedStore = await createDexieSyncStore(plugin);
    const reloadedEntry = await reopenedStore.getEntryByPath("Notes/alpha.md");

    expect(reloadedEntry?.entryId).toBe(firstEntryId);
    expect(reloadedEntry?.revision).toBe(0);
    expect(reloadedEntry?.deleted).toBe(false);
    await reopenedStore.close();
  });

  it("persists entries and sync connection across reopen", async () => {
    const plugin = createPlugin();

    const store = await createDexieSyncStore(plugin);
    const localVaultId = await store.readLocalVaultId();
    await store.upsertEntry(storedEntry({
      entryId: "entry-1", path: "Notes/dexie.md", revision: 2,
      blobId: "blob-2", hash: "hash-2", updatedAt: 123,
    }));
    await store.writeSyncConnection(connection(localVaultId));
    await store.setCursor(9);
    await store.close();

    const reopenedStore = await createDexieSyncStore(plugin);
    expect(await reopenedStore.readLocalVaultId()).toBe(localVaultId);
    expect(await reopenedStore.getEntryByPath("Notes/dexie.md")).toMatchObject({
      path: "Notes/dexie.md",
      revision: 2,
      blobId: "blob-2",
      hash: "hash-2",
      deleted: false,
      updatedAt: 123,
    });
    expect(await reopenedStore.readSyncConnection()).toEqual(connection(localVaultId, 9));
    await reopenedStore.close();
  });

  it("stores the local sync identity across reopen", async () => {
    const plugin = createPlugin();

    const firstStore = await createDexieSyncStore(plugin);
    const localVaultId = await firstStore.readLocalVaultId();
    expect(await firstStore.readSyncConnection()).toBeNull();
    await firstStore.writeSyncConnection({
      localVaultId: ` ${localVaultId} `,
      remoteVaultId: " remote-vault-1 ",
      lastPulledCursor: 0,
    });
    await firstStore.close();

    const reopenedStore = await createDexieSyncStore(plugin);
    expect(await reopenedStore.readSyncConnection()).toEqual(connection(localVaultId));
    await reopenedStore.close();
  });

  it("reads a persisted identity without creating a long-lived store", async () => {
    const plugin = createPlugin();

    expect(await readDexieSyncStoreConnection(plugin)).toBeNull();

    const store = await createDexieSyncStore(plugin);
    const localVaultId = await store.readLocalVaultId();
    await store.writeSyncConnection(connection(localVaultId));
    await store.close();

    expect(await readDexieSyncStoreConnection(plugin)).toEqual(connection(localVaultId));
  });

  it("stores cursors and pending mutations across reopen", async () => {
    const plugin = createPlugin();

    const firstStore = await createDexieSyncStore(plugin);
    const localVaultId = await firstStore.readLocalVaultId();
    await firstStore.writeSyncConnection(connection(localVaultId));
    const entryId = await getOrCreateEntryId(firstStore, "Notes/beta.md");
    const entry = storedEntry({
      entryId, path: "Notes/beta.md", revision: 3,
      blobId: "blob-3", hash: "hash-3", updatedAt: 123,
    });
    await firstStore.upsertEntry(structuredClone(entry));
    await firstStore.setCursor(42);
    const mutation: PendingMutationRow = {
      mutationId: "mutation-1",
      entryId,
      op: "upsert",
      baseRevision: 3,
      baseBlobId: "blob-3",
      baseHash: "hash-3",
      blobId: "blob-4",
      hash: "hash-4",
      encryptedMetadata: "ciphertext-4",
      createdAt: 500,
    };
    await markEntryDirty(firstStore, structuredClone(mutation));
    const blob = {
      blobId: "blob-3",
      hash: "hash-3",
      encryptedBytes: new Uint8Array([1, 2, 3]),
      cachedAt: 501,
    };
    await firstStore.putBlob(structuredClone(blob));
    await firstStore.close();

    const reopenedStore = await createDexieSyncStore(plugin);
    expect(await reopenedStore.getCursor()).toBe(42);

    const reloadedEntry = await reopenedStore.getEntryById(entryId);
    expect(reloadedEntry).toEqual(entry);

    const pending = await reopenedStore.listDirtyEntries();
    expect(pending).toEqual([mutation]);
    expect(await reopenedStore.getBlob("blob-3")).toEqual(blob);
    expect(await getEntryStateById(reopenedStore, entryId)).toMatchObject({
      entryId,
      remote: {
        revision: 3,
        blobId: "blob-3",
        hash: "hash-3",
      },
      base: {
        revision: 3,
        blobId: "blob-3",
        hash: "hash-3",
      },
      local: {
        blobId: "blob-3",
        hash: "hash-3",
      },
      dirty: {
        mutationId: "mutation-1",
        baseBlobId: "blob-3",
        blobId: "blob-4",
      },
    });

    await clearDirtyEntryByMutationId(reopenedStore, "mutation-1");
    expect(await reopenedStore.listDirtyEntries()).toEqual([]);
    await reopenedStore.close();

    const cleanStore = await createDexieSyncStore(plugin);
    onTestFinished(() => cleanStore.close());
    const [[clean]] = await cleanStore.readEntries([{ id: entryId }]);
    expect(clean).not.toHaveProperty("dirty");
    expect(clean).toMatchObject({ baseRevision: 3, localPath: "Notes/beta.md" });
    expect(Object.keys(clean).filter(key => key.startsWith("pending"))).toEqual([]);
    expect(await cleanStore.getDirtyEntryMutation(entryId)).toBeNull();
    expect(await cleanStore.countSyncProgress()).toEqual({ completedEntries: 1, totalEntries: 1 });
  });

  it("lists pending mutations by indexed queue order and clears by mutation id", async () => {
    const store = await openTestStore();

    for (const input of [
      { mutationId: "mutation-late", entryId: "entry-late", createdAt: 30 },
      { mutationId: "mutation-early", entryId: "entry-early", createdAt: 10 },
      { mutationId: "mutation-middle", entryId: "entry-middle", createdAt: 20 },
    ]) {
      await markEntryDirty(store, {
        ...input,
        op: "delete",
        baseRevision: 1,
        blobId: null,
        hash: null,
        encryptedMetadata: `ciphertext-${input.mutationId}`,
      });
    }

    const [[deleted]] = await store.readEntries([{ id: "entry-early" }]);
    expect(deleted).not.toHaveProperty("pendingBlobId");
    expect(deleted).not.toHaveProperty("pendingHash");
    const firstPage = await store.listDirtyEntries(2);
    expect(firstPage[0]).toMatchObject({ op: "delete", blobId: null, hash: null });
    expect(firstPage.map((entry) => entry.mutationId)).toEqual([
      "mutation-early",
      "mutation-middle",
    ]);

    expect((await store.listDirtyEntries(2, new Set(["entry-early"])))
      .map((entry) => entry.entryId)).toEqual(["entry-middle", "entry-late"]);

    await clearDirtyEntryByMutationId(store, "mutation-middle");

    expect((await store.listDirtyEntries()).map((entry) => entry.mutationId)).toEqual([
      "mutation-early",
      "mutation-late",
    ]);
  });

  it("keeps the current dirty mutation when replacement base validation fails", async () => {
    const store = await openTestStore();

    await store.upsertEntry(storedEntry({
      entryId: "entry-1", path: "Notes/base.md", revision: 3,
      blobId: "blob-3", hash: "hash-3",
    }));
    await markEntryDirty(store, {
      mutationId: "mutation-existing",
      entryId: "entry-1",
      op: "upsert",
      baseRevision: 3,
      baseBlobId: "blob-3",
      baseHash: "hash-3",
      blobId: "blob-existing",
      hash: "hash-existing",
      encryptedMetadata: "ciphertext-existing",
      createdAt: 2,
    });

    await expect(
      replaceDirtyEntry(store, {
        mutationId: "mutation-next",
        entryId: "entry-1",
        op: "upsert",
        baseRevision: 3,
        baseBlobId: "blob-missing",
        baseHash: "hash-missing",
        blobId: "blob-next",
        hash: "hash-next",
        encryptedMetadata: "ciphertext-next",
        createdAt: 3,
      }, { requireBaseBlob: true }),
    ).rejects.toThrow();

    expect(await store.getDirtyEntryMutation("entry-1")).toMatchObject({
      mutationId: "mutation-existing",
      blobId: "blob-existing",
      hash: "hash-existing",
    });
  });

  it("preserves entry counters while cursor metadata is updated concurrently", async () => {
    const store = await openTestStore();
    await store.writeSyncConnection({ localVaultId: await store.readLocalVaultId(), remoteVaultId: "remote", lastPulledCursor: 0 });
    for (let index = 0; index < 10; index += 1) {
      await Promise.all([
        store.setCursor(index + 1),
        store.upsertEntry({
          entryId: `entry-${index}`, path: `note-${index}.md`, revision: 1,
          blobId: null, hash: null, deleted: false, updatedAt: 1,
          localMtime: null, localSize: null,
        }),
      ]);
    }
    expect(await store.countSyncProgress()).toEqual({ completedEntries: 10, totalEntries: 10 });
    expect(await store.getCursor()).toBe(10);
  });

  it.each([
    { legacy: true, completed: 0, total: 0 },
    { legacy: false, completed: 2, total: 1 },
    { legacy: false, completed: -1, total: 0 },
    { legacy: false, completed: 0.5, total: 1 },
    { legacy: false, completed: 0, total: Number.MAX_SAFE_INTEGER + 1 },
  ])("repairs stale or impossible cached counters on reopen ($completed/$total)", async ({ legacy, completed, total }) => {
    const plugin = createPlugin();
    const store = await createDexieSyncStore(plugin);
    const localVaultId = await store.readLocalVaultId();
    await store.writeSyncConnection({ localVaultId, remoteVaultId: "remote", lastPulledCursor: 7 });
    await store.upsertEntry({
      entryId: "entry", path: "note.md", revision: 1, blobId: null,
      hash: null, deleted: false, updatedAt: 1, localMtime: null, localSize: null,
    });
    await store.close();
    const db = new SyncDexieDatabase(syncStoreDbName(localVaultId));
    await db.open();
    await db.metadata.update(METADATA_ID, legacy ? {
      progressSnapshotVersion: undefined, progress: undefined,
      progressCompletedEntries: completed, progressTotalEntries: total,
    } : {
      progress: { completedEntries: completed, totalEntries: total },
    });
    db.close();
    const reopened = await createDexieSyncStore(plugin);
    expect(await reopened.countSyncProgress()).toEqual({ completedEntries: 1, totalEntries: 1 });
    expect(await reopened.getCursor()).toBe(7);
    expect((await reopened.readSyncConnection())?.remoteVaultId).toBe("remote");
    await reopened.close();
  });

  it("recounts the post-write rows once if a delta makes the cache impossible", async () => {
    const store = await openTestStore();
    await store.upsertEntry(storedEntry({ entryId: "a", path: "a.md", revision: 1 }));
    await store.upsertEntry(storedEntry({ entryId: "b", path: "b.md", revision: 1 }));
    const db = new SyncDexieDatabase(syncStoreDbName(await store.readLocalVaultId()));
    await db.open();
    onTestFinished(() => db.close());
    await db.metadata.update(METADATA_ID, { progress: { completedEntries: 0, totalEntries: 0 } });

    await deleteEntry(store, "a");
    expect(await db.metadata.get(METADATA_ID)).toMatchObject({
      progress: { completedEntries: 1, totalEntries: 1 },
    });
  });

  it("counts progress without materializing store rows", async () => {
    const store = await openTestStore();

    await store.upsertEntry(storedEntry({
      entryId: "entry-synced", path: "Notes/synced.md", revision: 2,
      blobId: "blob-synced", hash: "hash-synced",
    }));
    await store.upsertEntry(storedEntry({
      entryId: "entry-pending", path: "Notes/pending.md", revision: 3,
      blobId: "blob-pending", hash: "hash-pending", updatedAt: 2,
    }));
    await store.upsertEntry(storedEntry({
      entryId: "entry-new", path: "Notes/new.md", revision: 0,
      blobId: "blob-new", hash: "hash-new", updatedAt: 3,
    }));
    await store.upsertEntry(
      storedEntry({ entryId: "entry-deleted", path: null, revision: 4, deleted: true, updatedAt: 4 }),
    );
    await store.upsertEntry(
      storedEntry({ entryId: "entry-delete-pending", path: null, revision: 5, deleted: true, updatedAt: 5 }),
    );
    await markEntryDirty(store, {
      mutationId: "mutation-pending",
      entryId: "entry-pending",
      op: "upsert",
      baseRevision: 3,
      blobId: "blob-pending-next",
      hash: "hash-pending-next",
      encryptedMetadata: "ciphertext-pending",
      createdAt: 10,
    });
    await markEntryDirty(store, {
      mutationId: "mutation-delete-pending",
      entryId: "entry-delete-pending",
      op: "delete",
      baseRevision: 5,
      blobId: null,
      hash: null,
      encryptedMetadata: "ciphertext-delete-pending",
      createdAt: 11,
    });

    const dexieStore = store as unknown as {
      db: { entries: { toArray: () => Promise<unknown[]> } };
    };
    const fullEntryScan = vi.spyOn(dexieStore.db.entries, "toArray");

    expect(await store.countSyncProgress()).toEqual({
      completedEntries: 1,
      totalEntries: 4,
    });
    expect(fullEntryScan).not.toHaveBeenCalled();

    await clearDirtyEntryByMutationId(store, "mutation-pending");
    expect(await store.countSyncProgress()).toEqual({
      completedEntries: 2,
      totalEntries: 4,
    });
    expect(fullEntryScan).not.toHaveBeenCalled();
  });

  it("lists synced deleted entries without treating tombstone paths as owners", async () => {
    const store = await openTestStore();

    await store.upsertEntry(storedEntry({
      entryId: "entry-deleted", path: "Notes/deleted.md", revision: 4,
      deleted: true, updatedAt: 40,
    }));
    await markEntryDirty(store, {
      mutationId: "mutation-delete",
      entryId: "entry-deleted",
      op: "delete",
      baseRevision: 4,
      blobId: null,
      hash: null,
      encryptedMetadata: "ciphertext-delete",
      createdAt: 50,
    });

    expect(await store.getEntryByPath("Notes/deleted.md")).toBeNull();
    expect(await getOrCreateEntryId(store, "Notes/deleted.md")).not.toBe(
      "entry-deleted",
    );
  });

  it("deletes the persisted sync database and stored connection", async () => {
    const plugin = createPlugin();
    const firstStore = await createDexieSyncStore(plugin);
    const localVaultId = await firstStore.readLocalVaultId();
    await firstStore.upsertEntry(storedEntry({
      entryId: "entry-1", path: "Notes/reset.md", revision: 2,
      blobId: "blob-2", hash: "hash-2", updatedAt: 123,
    }));
    await firstStore.writeSyncConnection({
      localVaultId,
      remoteVaultId: "remote-vault-reset",
      lastPulledCursor: 0,
    });
    await firstStore.setCursor(9);
    await firstStore.close();

    await clearDexieSyncStore(plugin);

    const resetStore = await createDexieSyncStore(plugin);
    expect(await listEntries(resetStore)).toEqual([]);
    expect(await resetStore.getCursor()).toBe(0);
    expect(await resetStore.readSyncConnection()).toBeNull();
    await resetStore.close();
  });
  it.each([3, 4])("keeps newer local edits when an ack arrives after remote revision %i", async (remoteRevision) => {
    const store = await openTestStore();
    const key = new Uint8Array(32).fill(17);
    const path = "note.md";
    const { before } = await pushWithConcurrentEdit(store, key, { entryId: "note", path, blobId: "accepted", baseRevision: 2 }, async () => {
      await store.upsertEntry({
        entryId: "note", path, revision: remoteRevision, blobId: "remote", hash: "remote-hash",
        deleted: false, updatedAt: 10, localMtime: null, localSize: null,
      });
      const pending: PendingMutationRow = {
        entryId: "note", mutationId: "newer-edit", op: "upsert", baseRevision: remoteRevision,
        baseBlobId: "remote", baseHash: "remote-hash", blobId: "new-local", hash: "new-hash", createdAt: 20,
        encryptedMetadata: await encryptSyncMetadata(key, { path, hash: "new-hash" }, {
          entryId: "note", revision: remoteRevision + 1, op: "upsert", blobId: "new-local",
        }),
      };
      await replaceDirtyEntry(store, pending);
      await applyLocalState(store, {
        entryId: "note", path, blobId: "new-local", hash: "new-hash", deleted: false,
        updatedAt: 20, localMtime: null, localSize: null,
      });
    });
    const after = await getEntryStateById(store, "note");
    expect(after?.local).toEqual(before?.local);
    expect(after?.dirty).toMatchObject({ mutationId: "newer-edit", baseRevision: remoteRevision, hash: "new-hash" });
    if (remoteRevision === 4) expect(after).toEqual(before);
    const dirty = after!.dirty!;
    await expect(decryptSyncMetadata(key, dirty.encryptedMetadata, {
      entryId: "note", revision: remoteRevision + 1, op: "upsert", blobId: "new-local",
    })).resolves.toEqual({ path, hash: "new-hash" });
  });

});

testSyncStore(openTestStore);
