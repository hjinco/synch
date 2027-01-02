import type { EntryRecord, SyncStore } from "@synch/sync-runtime/store";
import { applyLocalState, createEmptyEntryRecord, deleteEntry, SyncContentRuntime } from "@synch/sync-runtime/testing";
import { testScan } from "@synch/sync-runtime/testing/integration";
import { describe, expect, it, onTestFinished, vi } from "bun:test";
import Dexie from "dexie/dist/dexie.mjs";
import { createPlugin } from "./__tests__/dexie-store";
import { createDexieSyncStore } from "./dexie-store";
import { METADATA_ID, SyncDexieDatabase, syncStoreDbName } from "./dexie-store/database";
import { getOrCreateLocalVaultId } from "./dexie-store/local-vault";
import { scanPages } from "./dexie-store/scan-pages";

function clean(entryId: string, path = entryId + ".md"): EntryRecord {
  return {
    ...createEmptyEntryRecord(entryId),
    localKnown: true, localDeleted: false, localPath: path, localPathKey: path,
    localHash: "hash", localBlobId: entryId, localSize: 4, localMtime: 1.25,
    remoteKnown: true, remoteDeleted: false, remotePath: path, remotePathKey: path,
    remoteHash: "hash", remoteBlobId: entryId, remoteRevision: 1,
  };
}

function records(length: number) {
  return Array.from({ length }, (_, i) => clean(String(i).padStart(4, "0")));
}

function pending(entryId: string): EntryRecord {
  return {
    ...clean(entryId), pendingMutationId: "mutation-" + entryId,
    pendingOp: "upsert", pendingStatus: "pending", baseRevision: 1,
    baseBlobId: entryId, baseHash: "hash", pendingBlobId: "upload-" + entryId,
    pendingHash: "next-hash", pendingEncryptedMetadata: "ciphertext-" + entryId, pendingCreatedAt: 2.25,
  };
}

function legacyDatabase(name: string, version: number) {
  const db = new Dexie(name);
  db.version(version).stores(version === 1 ? {
    metadata: "&id", blobs: "&blobId,hash,role,refEntryId,cachedAt",
    entries: "&entryId,&remotePathKey,&localPathKey,dirty,pendingStatus,pendingMutationId,[dirty+pendingCreatedAt+entryId],[pendingStatus+pendingCreatedAt+entryId]",
  } : {
    entries: "&entryId,&remotePathKey,&localPathKey,pendingStatus,pendingMutationId,[pendingStatus+pendingCreatedAt+entryId],installingId",
    metadata: "&id", blobs: "&blobId", deferredFiles: "&entryId", textMerges: "&entryId",
    planObjects: "[plan+id],[plan+fingerprint],expiresAt", uploadParts: "[entryId+mutation+part]",
  });
  return db;
}

async function fixture(length: number, overrides: EntryRecord[] = []) {
  const plugin = createPlugin();
  const db = new SyncDexieDatabase(syncStoreDbName(getOrCreateLocalVaultId(plugin)));
  onTestFinished(() => db.close());
  await db.entries.bulkPut(records(length));
  if (overrides.length) await db.entries.bulkPut(overrides);
  const open = async () => {
    const store = await createDexieSyncStore(plugin);
    onTestFinished(() => store.close());
    return store;
  };
  return { db, open, store: await open() };
}

type Paired = [entryId: string, path: string, ...unknown[]];

async function scanRows(store: SyncStore, onFirst?: () => void) {
  const seen: (Paired | EntryRecord)[] = [];
  const totals = new Set<number>();
  await store.scanEntries("reconcile", (json, total) => {
    if (!totals.size) onFirst?.();
    totals.add(total);
    const page = JSON.parse(json) as { paired: Paired[] } | EntryRecord[];
    const rows = Array.isArray(page) ? page : page.paired;
    expect(rows.length).toBeLessThanOrEqual(500);
    seen.push(...rows);
  }, true);
  expect([...totals]).toEqual([seen.length]);
  return seen;
}

async function scan(store: SyncStore, onFirst?: () => void) {
  return (await scanRows(store, onFirst)).map(row => Array.isArray(row) ? row[1] : row.localPath);
}

function upsert(store: SyncStore, entryId: string, path = entryId + ".md") {
  return store.upsertEntry({
    entryId, path, revision: 2, hash: "hash", blobId: entryId, deleted: false,
    updatedAt: 2, localSize: 4, localMtime: 1.25,
  });
}

it("resolves mixed ID and path reads after a move, deletion and reuse of the old name", async () => {
  const { store } = await fixture(0, [
    { ...pending("moving"), localPath: "B.md", localPathKey: "B.md", remotePath: "A.md", remotePathKey: "A.md" },
    { ...clean("replacement", "A.md"), remoteKnown: false, remotePath: null, remotePathKey: null },
    { ...clean("deleted", "C.md"), remoteDeleted: true, remotePathKey: null },
    { ...clean("new-owner", "C.md"), localKnown: false, localPath: null, localPathKey: null },
  ]);
  const groups = await store.readEntries([
    { localPath: "A.md" }, { id: "moving" }, { remotePath: "A.md" }, { id: "missing" },
    { localPath: "B.md" }, { remotePath: "B.md" }, { id: "deleted" }, { remotePath: "C.md" },
    { id: "moving" }, { localPath: "C.md" }, { localPath: "B.md" },
  ]);
  expect(groups.map(group => group.map(row => row.entryId))).toEqual([
    ["replacement"], ["moving"], ["moving"], [], ["moving"], [], ["deleted"], ["new-owner"],
    ["moving"], ["deleted"], ["moving"],
  ]);
});

describe("Dexie pending pages", () => {
  it("finds recovery candidates after upgrade, including slot zero and matching content", async () => {
    const plugin = createPlugin();
    const old = legacyDatabase(syncStoreDbName(getOrCreateLocalVaultId(plugin)), 7);
    await old.table("entries").bulkPut([
      { ...pending("deleted"), pendingOp: "delete", pendingHash: null },
      { ...pending("blocked"), pendingStatus: "blocked", pendingBlockedReason: "incompatible_path" },
      { ...pending("moved"), v3Displacement: { slot: 0 }, pendingCreatedAt: 1 },
      { ...pending("copy"), v3Displacement: { slot: 2 }, pendingHash: "other" },
      pending("same"), { ...pending("unrelated"), pendingHash: "other" },
    ]);
    old.close();
    const store = await createDexieSyncStore(plugin);
    onTestFinished(() => store.close());
    const owners = async (hash: string | null) => {
      const [rows] = await store.readEntries([{ pending: { limit: null, exclude: [], event: { path: "new.md", oldPath: null, hash } } }]);
      return rows.map(row => row.entryId);
    };
    expect(await owners(null)).toEqual(["moved", "copy", "deleted"]);
    expect(await owners("next-hash")).toEqual(["moved", "copy", "deleted", "same"]);
    expect(await owners("other")).toEqual(["moved", "copy", "deleted", "unrelated"]);
    const db = new SyncDexieDatabase(old.name);
    onTestFinished(() => db.close());
    await db.entries.bulkPut([clean("moved"), clean("copy"), clean("deleted")]);
    expect(await owners(null)).toEqual([]);
    expect(await owners("next-hash")).toEqual(["same"]);
    const [full] = await store.readEntries([{ pending: { limit: null, exclude: [] } }]);
    expect(full.map(row => row.entryId)).toEqual(["same", "unrelated"]);
  });

  it("reads only matching v3 deletes and keeps legacy deletes across rewrites", async () => {
    const { store } = await fixture(0);
    const pendingV3 = { metadataKeyVersion: 1, contentKeyVersion: null, length: null, contentRef: null };
    const deletion = (id: string): EntryRecord => ({
      ...pending(id), pendingV3, basePath: id + ".md", pendingOp: "delete",
      pendingBlobId: null, pendingHash: null, localDeleted: true, localPathKey: null,
    });
    const write = (put: EntryRecord[]) => store.transactEntries({ op: "reconcile", entries: [], blobs: [] }, () => ({
      put, remove: [], blobs: [], progress: { completedEntries: 0, totalEntries: 0 },
    }));
    await write([
      ...records(256).map(row => deletion(row.entryId)),
      { ...deletion("legacy"), pendingV3: undefined, basePath: null },
      { ...deletion("blocked"), basePath: "0001.md", pendingStatus: "blocked", pendingBlockedReason: "incompatible_path" },
    ]);
    const owners = async (oldPath: string | null) => {
      const event = { path: "0007.md", oldPath, hash: null };
      const [rows] = await store.readEntries([{ pending: { limit: null, exclude: [], event } }]);
      return rows.map(row => row.entryId);
    };
    const reads = vi.spyOn(IDBIndex.prototype, "getAll");
    try {
      expect(await owners("0001.md")).toEqual(["0001", "0007", "legacy"]);
      expect(reads.mock.results.reduce((n, read) => read.type === "return" ? n + read.value.result.length : n, 0)).toBe(3);
    } finally {
      reads.mockRestore();
    }
    await write([deletion("legacy"), clean("0007")]);
    expect(await owners(null)).toEqual([]);
    expect(await owners("0001.md")).toEqual(["0001"]);
  });

  it("preserves creation order across skipped IDs, ties and short tails", async () => {
    const edits = records(310).map(({ entryId }) => pending(entryId));
    edits[309].pendingCreatedAt = 1;
    const { store } = await fixture(310, edits);
    const page = async (limit: number, exclude: string[]) => {
      const [result] = await store.readEntries([{ pending: { limit, exclude } }]);
      return result.map(row => row.entryId);
    };
    const first = await page(100, []);
    expect(first).toEqual(["0309", ...edits.slice(0, 99).map(row => row.entryId)]);
    const second = await page(100, [...first, "0000", "0150", "missing"]);
    expect(second).toEqual(edits.slice(99, 200).map(row => row.entryId).filter(id => id !== "0150"));
    const skipped = edits.slice(0, 307).map(row => row.entryId);
    expect(await page(100, skipped)).toEqual(["0309", "0307", "0308"]);
    expect(await page(0, skipped)).toEqual([]);
  });

  it("returns a slot per requested marker even when the deferred table is empty", async () => {
    const { store } = await fixture(2);
    const markers = store.deferredFiles!;
    const ids = ["0001", "0000", "0001"];
    const first = { entryId: "0001", path: "note.md", revision: 2 };
    expect(await markers.getMany(ids)).toEqual([undefined, undefined, undefined]);
    await markers.put([first], true);
    expect(await markers.getMany(ids)).toEqual([first, undefined, first]);
    await markers.remove(["0001"]);
    expect(await markers.getMany(ids)).toEqual([undefined, undefined, undefined]);
  });
});

describe("Dexie reconcile pages", () => {
  it("skips page lookups when a decision does not write entries", async () => {
    const { db, store } = await fixture(500);
    await scan(store);
    const reads = vi.spyOn(IDBObjectStore.prototype, "getAllKeys");
    try {
      const request = { op: "reconcile", entries: [], blobs: [] };
      expect(await store.transactEntries(request, () => null)).toBe(false);
      expect(await store.transactEntries(request, () => ({
        remove: [], put: [], blobs: [], progress: { completedEntries: 0, totalEntries: 0 },
      }))).toBe(true);
      expect(reads).not.toHaveBeenCalled();
    } finally {
      reads.mockRestore();
    }
    expect(await db.scanPages.count()).toBe(1);
  });

  it("reads only the candidate page key and its neighbors for a single edit", async () => {
    const { db, store } = await fixture(2000);
    const expected = await scan(store);
    const reads = vi.spyOn(IDBObjectStore.prototype, "getAllKeys");
    try {
      await upsert(store, "0650", "changed.md");
      expect(reads).toHaveBeenCalledTimes(2);
      expect(reads.mock.results[0].value).toHaveProperty("result", [["0999", "0499"], ["1499", "0999"]]);
      expect(reads.mock.results[1].value).toHaveProperty("result", [["0499", 0]]);
      reads.mockClear();
      await upsert(store, "0650", "again.md");
      expect(reads).toHaveBeenCalledOnce();
    } finally {
      reads.mockRestore();
    }
    expect(await db.scanPages.toCollection().primaryKeys()).toEqual([
      ["0499", 0], ["1499", "0999"], ["1999", "1499"],
    ]);
    expected[650] = "again.md";
    expect(await scan(store)).toEqual(expected);
  });

  it("deduplicates moved IDs and bounds requests for a large batch", async () => {
    const { db, store } = await fixture(2000);
    await scan(store);
    const replace = (ids: string[]) => store.transactEntries({ op: "reconcile", entries: [], blobs: [] }, () => ({
      remove: ids, put: ids.map(id => clean(id, "new-" + id + ".md")),
      blobs: [], progress: { completedEntries: 0, totalEntries: 0 },
    }));
    const reads = vi.spyOn(IDBObjectStore.prototype, "getAllKeys");
    try {
      await replace(["0498", "0499", "0500"]);
      // A remove and put for one ID share the same two directional reads.
      expect(reads).toHaveBeenCalledTimes(6);
      reads.mockClear();
      await replace(["0501", "0510", "0600", "0750", "0999", "1500", "1999"]);
      expect(reads).toHaveBeenCalledOnce();
    } finally {
      reads.mockRestore();
    }
    expect(await db.scanPages.toCollection().primaryKeys()).toEqual([["1499", "0999"]]);
    expect(await scan(store)).toEqual((await db.entries.toArray()).map(row => row.localPath));
  });

  it("upgrades a v7 vault with the existing checkpoint, progress and entries", async () => {
    const plugin = createPlugin();
    const old = legacyDatabase(syncStoreDbName(getOrCreateLocalVaultId(plugin)), 7);
    await old.table("entries").bulkPut(records(500));
    await old.table("metadata").put({
      id: METADATA_ID, remoteVaultId: "remote", lastPulledCursor: 12,
      progressSnapshotVersion: 1, progressCompletedEntries: 500, progressTotalEntries: 500,
    });
    old.close();
    const store = await createDexieSyncStore(plugin);
    onTestFinished(() => store.close());
    const db = new SyncDexieDatabase(old.name);
    onTestFinished(() => db.close());
    const metadata = await db.metadata.get(METADATA_ID);
    expect(metadata).toMatchObject({
      progressSnapshotVersion: 2, progress: { completedEntries: 500, totalEntries: 500 },
    });
    expect(metadata).not.toHaveProperty("progressCompletedEntries");
    expect(metadata).not.toHaveProperty("progressTotalEntries");
    expect(await store.getCursor()).toBe(12);
    expect(await store.countSyncProgress()).toEqual({ completedEntries: 500, totalEntries: 500 });
    expect(await scan(store)).toEqual(records(500).map(r => r.localPath));
    expect(await db.scanPages.count()).toBe(1);
  });

  it("reuses clean pages after reopening and scans holes without losing keys at either boundary", async () => {
    const { db, open, store } = await fixture(1500);
    const before = await scan(store);
    expect(await db.scanPages.count()).toBe(3);
    await store.close();
    const reopened = await open();
    const reads = vi.spyOn(IDBObjectStore.prototype, "getAll");
    try {
      expect(await scan(reopened)).toEqual(before);
      expect(reads).not.toHaveBeenCalled();
    } finally {
      reads.mockRestore();
    }
    const check = async () => {
      const expected = (await db.entries.toArray()).map(r => r.localPath);
      expect(await scan(reopened)).toEqual(expected);
    };
    await deleteEntry(reopened, "0999");
    await check();
    await upsert(reopened, "0999", "경계.md");
    await upsert(reopened, "0720a");
    await check();
    await deleteEntry(reopened, "0499");
    await upsert(reopened, "0000a");
    await upsert(reopened, "1499a");
    await check();
    await check();
  });

  it("keeps a single snapshot without reviving pages invalidated by another writer", async () => {
    const { db, open, store } = await fixture(1000);
    const writer = await open();
    const before = (await db.entries.toArray()).map(r => r.localPath);
    let write: Promise<void> | undefined;
    const snapshot = await scan(store, () => {
      write = Dexie.ignoreTransaction(() => upsert(writer, "0999", "changed.md"));
    });
    await write;
    expect(snapshot).toEqual(before);
    expect((await scan(store)).at(-1)).toBe("changed.md");
    expect((await scan(store)).at(-1)).toBe("changed.md");
  });

  it("keeps neighboring pages through repeated renames and reloads just the renamed entry", async () => {
    const { db, store } = await fixture(1000);
    const expected = await scan(store);
    for (const path of ["draft.md", "renamed.md"]) {
      await applyLocalState(store, {
        entryId: "0042", path, hash: "hash", blobId: "0042",
        deleted: false, updatedAt: 2, localSize: 4, localMtime: 2.25,
      });
      expect(await db.scanPages.toCollection().primaryKeys()).toEqual([["0999", "0499"]]);
    }
    expected[42] = "renamed.md";
    expect(await scan(store)).toEqual(expected);
    const page = await db.scanPages.get(["0499", 0]);
    expect(page?.parts).toEqual([expect.any(String), ["0042"], expect.any(String)]);
    expect(JSON.stringify(page)).not.toContain("renamed.md");
    const reads = vi.spyOn(IDBObjectStore.prototype, "getAll");
    try {
      expect(await scan(store)).toEqual(expected);
      expect(reads).not.toHaveBeenCalled();
    } finally {
      reads.mockRestore();
    }
  });

  it("keeps pending edits and tombstones in key order across cached page boundaries", async () => {
    const overrides: EntryRecord[] = [
      pending("0000"),
      { ...createEmptyEntryRecord("0001"), localKnown: true, remoteKnown: true, remoteRevision: 4 },
      { ...clean("0234"), localHash: "unpublished" },
      { ...clean("0235"), localBlobId: "other-blob" },
      { ...pending("0499"), pendingOp: "delete", localDeleted: true, pendingBlobId: null, pendingHash: null },
      pending("0500"),
      { ...clean("0999"), remoteKnown: false, remotePath: null, remotePathKey: undefined },
    ];
    const { db, store, open } = await fixture(1000, overrides);
    const expected = records(1000).map(row => row.entryId);
    const check = async (reader: SyncStore) => {
      const rows = await scanRows(reader);
      expect(rows.map(row => Array.isArray(row) ? row[0] : row.entryId)).toEqual(expected);
      expect(rows[0]).toMatchObject({
        pendingMutationId: "mutation-0000", pendingStatus: "pending", pendingOp: "upsert",
        baseRevision: 1, baseBlobId: "0000", baseHash: "hash",
        pendingBlobId: "upload-0000", pendingHash: "next-hash", pendingEncryptedMetadata: "ciphertext-0000",
        pendingCreatedAt: 2.25,
      });
      expect(rows[1]).toMatchObject({ localDeleted: true, remoteDeleted: true, remoteRevision: 4 });
      expect(rows[234]).toMatchObject({ localHash: "unpublished", remoteHash: "hash" });
      expect(rows[235]).toMatchObject({ localBlobId: "other-blob", remoteBlobId: "0235" });
      expect(rows[499]).toMatchObject({ pendingOp: "delete", localDeleted: true, pendingHash: null });
      expect(rows[500]).toMatchObject({ pendingMutationId: "mutation-0500" });
      expect(rows[999]).toMatchObject({ remoteKnown: false, remotePath: null });
    };
    await check(store);
    const pages = await db.scanPages.toArray();
    expect(pages.map(page => page.parts.filter(Array.isArray))).toEqual([
      [["0000", "0001"], ["0234", "0235"], ["0499"]], [["0500"], ["0999"]],
    ]);
    expect(JSON.stringify(pages)).not.toMatch(/ciphertext-|upload-|mutation-|unpublished|other-blob/);
    await store.close();
    await check(await open());
  });

  it("falls back before emitting any cached runs when one of several source IDs is missing", async () => {
    const { db, store } = await fixture(1000, [pending("0100"), pending("0400")]);
    await scan(store);
    expect(await db.scanPages.count()).toBe(2);
    // Simulate a stale page whose total still matches the source.
    await db.transaction("rw", db.entries, async () => {
      await db.entries.delete("0400");
      await db.entries.put(clean("0300a"));
    });
    const expected = (await db.entries.toArray()).map(row => row.localPath);
    expect(await scan(store)).toEqual(expected);
    expect(await scan(store)).toEqual(expected);
  });

  it("rebuilds a mixed page if a stored ID is replaced by another valid key", async () => {
    const { db, store } = await fixture(500, [pending("0042")]);
    const expected = await scan(store);
    const page = await db.scanPages.get(["0499", 0]);
    const parts = page!.parts.map(part => typeof part === "string" ? part : ["0043"]);
    await db.scanPages.update(["0499", 0], { parts });
    expect(await scan(store)).toEqual(expected);
    expect((await db.scanPages.get(["0499", 0]))?.parts).toEqual(page!.parts);
  });

  it("rejects a malformed live pending revision before queuing any deletions", async () => {
    const { db, store } = await fixture(500, [pending("0042")]);
    await scan(store);
    expect(await db.scanPages.count()).toBe(1);
    await db.table("entries").update("0042", { pendingBaseV3: null });
    const contentRuntime = new SyncContentRuntime();
    onTestFinished(() => contentRuntime.dispose());
    const service = testScan({
      contentRuntime, getSyncStore: () => store, getRemoteVaultKey: () => new Uint8Array(32),
      scanner: { listFiles: async () => [] },
    });
    const writes = vi.spyOn(store, "transactEntries");
    await expect(service.reconcileOnce()).rejects.toThrow("Invalid sync entry batch");
    expect(writes).not.toHaveBeenCalled();
  });

  it("caps live lookups at 64 per page, including across disjoint segments", async () => {
    const sparse = (start: number, length: number) =>
      Array.from({ length }, (_, i) => pending(String(start + i * 7).padStart(4, "0")));
    const allowed = sparse(0, 64);
    const { db, store } = await fixture(1000, [...allowed, ...sparse(500, 65)]);
    const expected = await scan(store);
    const pages = await db.scanPages.toArray();
    expect(pages).toHaveLength(1);
    expect(pages[0].parts.filter(Array.isArray).flat()).toEqual(allowed.map(row => row.entryId));
    expect(await scan(store)).toEqual(expected);
  });

  it("rolls back invalidation with a rejected write and propagates visitor errors once", async () => {
    const { db, store } = await fixture(1000);
    const failure = new Error("invalid batch");
    const visit = vi.fn(() => { throw failure; });
    await expect(store.scanEntries("reconcile", visit, true)).rejects.toBe(failure);
    expect(visit).toHaveBeenCalledOnce();
    const snapshot = await scan(store);
    expect(await db.scanPages.count()).toBe(2);
    await expect(store.transactEntries({ op: "reconcile", entries: [], blobs: [] }, () => ({
      remove: ["0001"], put: [clean("0001", "0002.md")], blobs: [],
      progress: { completedEntries: 0, totalEntries: 0 },
    }))).rejects.toThrow();
    expect(await db.scanPages.count()).toBe(2);
    expect((await db.entries.get("0001"))?.localPath).toBe("0001.md");
    expect(await scan(store)).toEqual(snapshot);
  });

  it("keeps local recovery and current commit records separate from abandoned uploads", async () => {
    const name = syncStoreDbName(getOrCreateLocalVaultId(createPlugin()));
    const old = legacyDatabase(name, 7);
    const pendingV3 = { metadataKeyVersion: 1, contentKeyVersion: 1, length: 4, contentRef: null };
    const protectedRows = [
      { ...pending("move"), pendingV3, v3Displacement: { slot: 0 } },
      { ...pending("merge"), pendingV3, v3MergeOutput: {} },
      { ...pending("write"), pendingV3 },
      { ...pending("commit"), pendingV3, uploadCommitMutationId: "mutation-commit" },
    ];
    await old.table("textMerges").put({ entryId: "write" });
    await old.table("entries").bulkPut([
      ...protectedRows, { ...pending("queued"), queuedV2MutationId: "mutation-queued" },
    ]);
    await old.table("entries").update("move", { v3UploadAttempt: { phase: "sending" } });
    old.close();
    const db = new SyncDexieDatabase(name);
    onTestFinished(() => db.close());
    expect(await db.entries.bulkGet(protectedRows.map(row => row.entryId))).toEqual(protectedRows);
    expect(await db.entries.get("queued")).not.toHaveProperty("pendingMutationId");
  });

  it("rediscovers old uploads from disk after upgrade even when the saved file stats still match", async () => {
    const plugin = createPlugin();
    const old = legacyDatabase(syncStoreDbName(getOrCreateLocalVaultId(plugin)), 7);
    const id = "00000000-0000-4000-8000-000000000001";
    const base = {
      metadataKeyVersion: 1, contentKeyVersion: 1, length: 4,
      contentRef: { rootKind: "block" as const, rootId: "00000000-0000-4000-8000-000000000002" },
    };
    const edit = {
      ...pending(id), basePath: "edit.md", baseDeleted: false, baseV3: base, baseBlobId: null,
      remotePath: "edit.md", remotePathKey: "edit.md", remoteV3: base, remoteBlobId: null,
      baseHash: "ab".repeat(32), remoteHash: "ab".repeat(32), localHash: "cd".repeat(32),
      localPath: "edit.md", localPathKey: "edit.md", localBlobId: null, localV3: { ...base, contentRef: null },
      pendingV3: { ...base, contentRef: null }, v3UploadAttempt: { phase: "committing" },
    };
    const create = {
      ...createEmptyEntryRecord("new"), localKnown: true, localDeleted: false, localPath: "new.md",
      localPathKey: "new.md", pendingOp: "upsert", pendingStatus: "pending", pendingCreatedAt: 1,
      pendingMutationId: "new-edit", queuedBlockMutationId: "new-edit", pendingV3: edit.pendingV3,
    };
    await old.table("entries").bulkPut([edit, create]);
    await old.table("uploadParts").put({ entryId: id, mutation: edit.pendingMutationId, part: "1" });
    await old.table("metadata").put({
      id: METADATA_ID, remoteVaultId: "00000000-0000-4000-8000-000000000009", lastPulledCursor: 12,
      progressSnapshotVersion: 1, progressCompletedEntries: 0, progressTotalEntries: 2,
    });
    old.close();

    const store = await createDexieSyncStore(plugin);
    onTestFinished(() => store.close());
    const db = new SyncDexieDatabase(old.name);
    onTestFinished(() => db.close());
    const [row] = await db.entries.toArray();
    expect(db.backendDB().objectStoreNames.contains("uploadParts")).toBe(false);
    expect(await db.entries.count()).toBe(1);
    expect(row).toMatchObject({
      entryId: id, baseRevision: 1, localHash: edit.baseHash, localV3: base, localSize: null, localMtime: null,
    });
    expect(row).not.toHaveProperty("v3UploadAttempt");
    expect(await store.listDirtyEntries()).toEqual([]);
    expect(await store.getCursor()).toBe(12);
    expect(await store.countSyncProgress()).toEqual({ completedEntries: 1, totalEntries: 1 });
    const contentRuntime = new SyncContentRuntime();
    onTestFinished(() => contentRuntime.dispose());
    const service = testScan({
      contentRuntime, getSyncStore: () => store, getRemoteVaultKey: () => new Uint8Array(32),
      scanner: { listFiles: async () => ["edit.md", "new.md"].map((path, i) => ({
        path, size: 4, mtime: 1.25, readBytes: async () => new Uint8Array(4).fill(i),
      })) },
    });
    expect(await service.reconcileOnce()).toEqual({
      filesScanned: 2, filesQueuedForUpsert: 2, filesQueuedForDelete: 0,
    });
  });

  it.each([1, undefined])("keeps pages disabled after a downgrade to progress version %s", async version => {
    const { db, open, store } = await fixture(500);
    await store.writeSyncConnection({
      localVaultId: await store.readLocalVaultId(), remoteVaultId: "remote", lastPulledCursor: 7,
    });
    await scan(store);
    expect(await db.scanPages.count()).toBe(1);
    // Older writers rebuild the progress snapshot but do not know about scanPages.
    await db.transaction("rw", db.entries, db.metadata, async () => {
      await db.metadata.put({
        id: METADATA_ID, remoteVaultId: "remote", lastPulledCursor: 7,
        progressSnapshotVersion: version, progressCompletedEntries: 500, progressTotalEntries: 500,
      });
      await db.entries.put(clean("0042", "legacy.md"));
    });
    expect(await store.countSyncProgress()).toEqual({ completedEntries: 500, totalEntries: 500 });
    await store.setCursor(8);
    expect((await scan(store))[42]).toBe("legacy.md");
    await store.close();
    const reopened = await open();
    expect(await reopened.getCursor()).toBe(8);
    expect((await scan(reopened))[42]).toBe("legacy.md");
    // An older window can still write without updating the progress delta.
    await upsert(reopened, "0500");
    await db.entries.put(clean("0042", "later.md"));
    expect((await scan(reopened))[42]).toBe("later.md");
    expect(await db.scanPages.count()).toBe(0);
    expect(await db.metadata.get(METADATA_ID)).toMatchObject({
      progressSnapshotVersion: 1, progressCompletedEntries: 501, progressTotalEntries: 501,
    });
  });

  it.each([1, 7])("detects a v%s writer that reconnects without touching metadata", async version => {
    const plugin = createPlugin();
    const old = legacyDatabase(syncStoreDbName(getOrCreateLocalVaultId(plugin)), version);
    onTestFinished(() => old.close());
    await old.table("entries").bulkPut(records(500));
    // Dexie reports the expected version changes and automatic schema patch.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const store = await createDexieSyncStore(plugin);
      onTestFinished(() => store.close());
      expect((await scan(store))[42]).toBe("0042.md");
      const db = new SyncDexieDatabase(old.name);
      onTestFinished(() => db.close());
      expect(await db.scanPages.count()).toBe(1);
      // The upgrade closed the old handle, but Dexie can reopen it on write
      // without running the plugin's metadata initialization a second time.
      await old.table("entries").put(clean("0042", "legacy.md"));
      expect((await scan(store))[42]).toBe("legacy.md");
    } finally {
      warn.mockRestore();
    }
  });

  it("resets overlapping ranges before they can hide edits to a cached page", async () => {
    const { db, store } = await fixture(1000);
    await scan(store);
    const page = await db.scanPages.get(["0499", 0]);
    await db.scanPages.put({ ...page!, last: "0420" });
    await upsert(store, "0042", "changed.md");
    expect((await scan(store))[42]).toBe("changed.md");
    expect(await db.scanPages.count()).toBe(2);
  });

  it("does not revive an older overlapping tail when invalidating the newer one", async () => {
    const { db, store } = await fixture(800);
    await scan(store);
    const older = await db.scanPages.get(["0799", "0499"]);
    await upsert(store, "0700", "new.md");
    await db.entries.bulkPut(records(1000).slice(800));
    expect((await scan(store))[700]).toBe("new.md");
    // Both tails have valid checksums. Only their overlap reveals the stale copy.
    await db.scanPages.put(older!);
    await upsert(store, "0999", "latest.md");
    const snapshot = await scan(store);
    expect(snapshot[700]).toBe("new.md");
    expect(snapshot[999]).toBe("latest.md");
  });

  it("detects overlaps beyond a write's lookup window before reusing pages", async () => {
    const { db, store } = await fixture(1000);
    const expected = await scan(store);
    const page = await db.scanPages.get(["0499", 0]);
    // These two keys look disjoint, but both mask the original first page.
    await db.scanPages.bulkPut([{ ...page!, last: "0100" }, { ...page!, after: "0100", last: "0200" }]);
    await upsert(store, "0042", "changed.md");
    expected[42] = "changed.md";
    expect(await scan(store)).toEqual(expected);
    expect(await db.scanPages.count()).toBe(2);
  });

  it("does not queue edits or deletes for a corrupted cached path of the same length", async () => {
    const { db, store } = await fixture(1000);
    const snapshot = await scan(store);
    const page = await db.scanPages.get(["0999", "0499"]);
    const [json] = page!.parts;
    if (typeof json !== "string") throw new Error("Expected a cached clean page");
    await db.scanPages.update(["0999", "0499"], { parts: [json.replace("0999.md", "oops.md")] });
    const contentRuntime = new SyncContentRuntime();
    onTestFinished(() => contentRuntime.dispose());
    const readBytes = vi.fn(async () => new Uint8Array(4));
    const service = testScan({
      contentRuntime, getSyncStore: () => store, getRemoteVaultKey: () => new Uint8Array(32),
      scanner: { listFiles: async () => snapshot.map(path => ({ path: path!, size: 4, mtime: 1.25, readBytes })) },
    });
    await expect(service.reconcileOnce()).resolves.toEqual({
      filesScanned: 1000, filesQueuedForDelete: 0, filesQueuedForUpsert: 0,
    });
    expect(readBytes).not.toHaveBeenCalled();
    expect(await store.listDirtyEntries()).toEqual([]);
  });

  it("delivers each entry once if writing the cache exhausts the quota", async () => {
    const { store } = await fixture(1000);
    const writes = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementationOnce(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    try {
      expect(await scan(store)).toEqual(records(1000).map(r => r.localPath));
      expect(writes).toHaveBeenCalled();
    } finally {
      writes.mockRestore();
    }
  });

  it("bounds cold cache fills and completes the remaining pages on later scans", async () => {
    const { db } = await fixture(4);
    // Model two large projections without allocating a large number of entries.
    const padding = "x".repeat(1024 * 1024);
    const encode = vi.fn((rows: EntryRecord[]) => JSON.stringify({ paired: rows.map(r => [r.entryId, padding]) }));
    const visit = vi.fn();
    for (const [expectedFills, expectedEncodes] of [[1, 2], [2, 1], [2, 0]]) {
      await scanPages(db, 2, encode, visit);
      expect(await db.scanPages.count()).toBe(expectedFills);
      expect(encode).toHaveBeenCalledTimes(expectedEncodes);
      expect(visit).toHaveBeenCalledTimes(2);
      encode.mockClear();
      visit.mockClear();
    }
  });
});
