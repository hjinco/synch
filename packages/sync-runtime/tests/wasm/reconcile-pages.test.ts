import { expect, vi } from "bun:test";
import { encodeUtf8, hashBytes } from "@synch/sync-runtime/content";
import { DEFAULT_SYNC_FILE_RULES } from "@synch/sync-runtime/rules";
import type { RevisionInfo } from "@synch/sync-runtime/store";
import { applyLocalState } from "../support/entries";
import { syncedEntry } from "../support/fixtures/sync";
import { it } from "../support/memory/store-test";
import { createScan } from "../support/scenarios/operations";
import { InMemorySyncStore } from "../support/memory/in-memory-sync-store";
import { InMemoryVaultAdapter } from "../support/memory/in-memory-vault-adapter";
import { createTestRuntime } from "./runtime-helpers";

const entryId = "00000000-0000-4000-8000-000000000001";
const path = "노트/📓.md";
const bytes = encodeUtf8("note");
const v3: RevisionInfo = {
  metadataKeyVersion: 1,
  contentKeyVersion: 1,
  length: bytes.length,
  contentRef: { rootKind: "block", rootId: "00000000-0000-4000-8000-000000000002" },
};
const clean = syncedEntry({
  entryId,
  path,
  revision: 7,
  hash: "ab".repeat(32),
  blobId: null,
  localSize: bytes.length,
  localMtime: 10.25,
  updatedAt: 5,
  v3,
});

it("reads the attachment only for the first v3 draft of each scan", async ({ onTestFinished }) => {
  const vaultId = crypto.randomUUID();
  const store = new InMemorySyncStore("local", vaultId);
  class BlockVault extends InMemoryVaultAdapter {
    readonly blockReader = "bounded";
    readBlock = this.readBytes.bind(this);
  }
  const vault = new BlockVault();
  const { syncRuntime } = createTestRuntime(vault, { readDeployment: async () => "v3" });
  onTestFinished(() => syncRuntime.dispose());
  await syncRuntime.attachVault(store, vaultId);
  const read = vi.spyOn(store, "readSyncConnection");
  await syncRuntime.reconcileOnce();
  expect(read).not.toHaveBeenCalled();
  for (let i = 0; i < 24; i++) vault.seedText(`notes/${i}.md`, `note ${i}`);
  expect((await syncRuntime.reconcileOnce()).filesQueuedForUpsert).toBe(24);
  expect(read).toHaveBeenCalledOnce();
  const write = vi.spyOn(store, "transactEntries");
  vault.seedFile(path, bytes);
  read.mockResolvedValueOnce(null);
  await expect(syncRuntime.reconcileOnce()).rejects.toThrow("Missing vault attachment");
  read.mockResolvedValueOnce({
    localVaultId: "local",
    remoteVaultId: "invalid",
    lastPulledCursor: 0,
  });
  await expect(syncRuntime.reconcileOnce()).rejects.toThrow("Invalid v3 UUID");
  expect(write).not.toHaveBeenCalled();
  expect((await syncRuntime.reconcileOnce()).filesQueuedForUpsert).toBe(1);
  expect(read).toHaveBeenCalledTimes(4);
  expect(await store.listDirtyEntries()).toHaveLength(25);
});

it.for([false, true])(
  "preserves v2 and v3 identities when refreshing only a fractional mtime (paired=%s)",
  async (paired, { store }) => {
    const hash = await hashBytes(bytes);
    await store.upsertEntry({ ...clean, hash });
    await applyLocalState(store, { ...clean, hash, updatedAt: 12 });
    await store.upsertEntry({
      ...clean,
      v3: undefined,
      hash,
      entryId: "old",
      path: "old.md",
      blobId: "blob",
    });
    const [before] = await store.readEntries(["all"]);
    const scanEntries = store.scanEntries.bind(store);
    const pages: boolean[] = [];
    vi.spyOn(store, "scanEntries").mockImplementation((fields, visit, allowed) =>
      scanEntries(
        fields,
        (json, total) => {
          pages.push("paired" in JSON.parse(json));
          visit(json, total);
        },
        paired && allowed,
      ),
    );
    const read = vi.fn(async () => bytes.slice());
    const mtime = 10.250000000000002;
    const scan = createScan(store, {
      scanner: {
        listFiles: async () => [
          { path, mtime, size: bytes.length, readBytes: read },
          { path: "old.md", mtime: 10.25, size: bytes.length, readBytes: read },
        ],
      },
    });
    expect(await scan.reconcileOnce()).toEqual({
      filesScanned: 2,
      filesQueuedForUpsert: 0,
      filesQueuedForDelete: 0,
    });
    expect(pages).toEqual([paired]);
    expect(read).toHaveBeenCalledOnce();
    const [after] = await store.readEntries(["all"]);
    expect(after).toEqual(
      before.map((row) => (row.entryId === entryId ? { ...row, localMtime: mtime } : row)),
    );
  },
);

it("keeps distinct sides and partial edits in the full projection for the entire page", async ({
  store,
}) => {
  await store.upsertEntry(clean);
  const [[row]] = await store.readEntries(["all"]);
  const second = { ...row, entryId: "00000000-0000-4000-8000-000000000003" };
  const read = vi.spyOn(store, "readEntries");
  for (const change of [
    { remotePath: "other.md" },
    { localHash: "aa".repeat(32) },
    { baseRevision: 6 },
    { remoteV3: { ...v3, contentKeyVersion: 2 } },
    { pendingMutationId: "partial" },
  ]) {
    read.mockResolvedValueOnce([[row, { ...second, ...change }]]);
    const visit = vi.fn((json: string) => {
      expect(JSON.parse(json)).toMatchObject([{ entryId }, { entryId: second.entryId, ...change }]);
    });
    await store.scanEntries("reconcile", visit, true);
    expect(visit).toHaveBeenCalledOnce();
  }
});

it("rejects malformed v3 snapshots before an absent file can be queued for deletion", async ({
  store,
}) => {
  await store.upsertEntry(clean);
  const [[row]] = await store.readEntries(["all"]);
  const transact = vi.spyOn(store, "transactEntries");
  const scan = createScan(store);
  const scanEntries = store.scanEntries.bind(store);
  const read = vi.spyOn(store, "readEntries");
  const pages = vi.spyOn(store, "scanEntries");
  for (const invalid of [
    null,
    Infinity,
    { ...v3, contentRef: { ...v3.contentRef, unexpected: true } },
  ]) {
    const bad = Object.assign({}, row, { localV3: invalid, remoteV3: invalid, baseV3: invalid });
    // Supply the corrupt entry only to the scan, after recovery and attachment.
    pages.mockImplementationOnce((...args) => {
      read.mockResolvedValueOnce([[bad]]);
      return scanEntries(...args);
    });
    await expect(scan.reconcileOnce()).rejects.toThrow("Invalid sync entry batch");
  }
  expect(transact).not.toHaveBeenCalled();
});

it("rejects an ambiguous paired page instead of treating a missing revision type as legacy", async ({
  store,
}) => {
  const scan = createScan(store);
  const pages = vi.spyOn(store, "scanEntries");
  const transact = vi.spyOn(store, "transactEntries");
  const fields = {
    entry_id: entryId,
    path,
    revision: 7,
    hash: clean.hash,
    blob_id: null,
    mtime: 10.25,
    size: bytes.length,
    local_updated: 12,
    remote_updated: 5,
  };
  for (const page of [
    { paired: [fields] },
    { paired: [{ ...fields, v3, dirty: true }] },
    { paired: [{ ...fields, v3 }], pending: [] },
  ]) {
    pages.mockImplementationOnce(async (_, visit) => visit(JSON.stringify(page), 1));
    await expect(scan.reconcileOnce()).rejects.toThrow("Invalid sync entry batch");
  }
  expect(transact).not.toHaveBeenCalled();
});

it("rechecks changed pages, page boundaries and live files on consecutive scans", async ({
  store,
  onTestFinished,
}) => {
  const vault = new InMemoryVaultAdapter();
  const { syncRuntime } = createTestRuntime(vault);
  onTestFinished(() => syncRuntime.dispose());
  const hash = await hashBytes(bytes);
  const files = [path, "next.md", "last.md"];
  const ids = files.map((_, i) => entryId.slice(0, -1) + (i + 1));
  for (const [i, name] of files.entries()) {
    vault.seedFile(name, bytes, 10.25);
    await store.upsertEntry({ ...clean, path: name, entryId: ids[i], hash });
  }
  await syncRuntime.attachVault(store, "vault-1");
  const read = vi.spyOn(vault, "readBytes");
  const pair = (i: number, time = 10.25) => [
    ids[i],
    files[i],
    7,
    hash,
    null,
    time,
    bytes.length,
    5,
    5,
    v3,
  ];
  let pages = [[pair(0)], [pair(1)], [pair(2)]];
  const visitPages = vi.spyOn(store, "scanEntries").mockImplementation(async (_, visit) => {
    for (const paired of pages) visit(JSON.stringify({ paired }), files.length);
  });
  const scan = async () =>
    expect(await syncRuntime.reconcileOnce()).toEqual({
      filesScanned: 3,
      filesQueuedForUpsert: 0,
      filesQueuedForDelete: 0,
    });
  await scan();
  await scan();
  expect(read).not.toHaveBeenCalled();
  pages[1] = [pair(1, 10.250000000000002)];
  await scan();
  expect(read.mock.calls).toEqual([["next.md"]]);
  pages = [[pair(0), pair(1)], [pair(2)]];
  await scan();
  vault.seedFile(path, bytes, 11);
  await scan();
  expect(read.mock.calls).toEqual([["next.md"], [path]]);
  expect(visitPages).toHaveBeenCalledTimes(5);
  expect((await store.getEntryById(entryId))?.localMtime).toBe(11);
});

it("applies current exclusions without changing the reusable snapshot", async ({
  store,
  onTestFinished,
}) => {
  const vault = new InMemoryVaultAdapter();
  let rules = DEFAULT_SYNC_FILE_RULES;
  const { syncRuntime } = createTestRuntime(vault, { getSyncFileRules: () => rules });
  onTestFinished(() => syncRuntime.dispose());
  for (const file of [
    { entryId, path },
    { entryId: crypto.randomUUID(), path: "visible.md" },
  ]) {
    vault.seedFile(file.path, bytes, 10.25);
    await store.upsertEntry({ ...clean, ...file });
  }
  await syncRuntime.attachVault(store, "vault-1");
  const write = vi.spyOn(store, "transactEntries");
  const read = vi.spyOn(vault, "readBytes");
  for (const excludedFolders of [[], ["노트"], []]) {
    rules = { ...DEFAULT_SYNC_FILE_RULES, excludedFolders };
    syncRuntime.invalidateDeviceFileRules();
    expect(await syncRuntime.reconcileOnce()).toEqual({
      filesScanned: excludedFolders.length ? 1 : 2,
      filesQueuedForUpsert: 0,
      filesQueuedForDelete: 0,
    });
  }
  expect(read).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

it("never trusts a partial or corrupt snapshot after a cache hit", async ({
  store,
  onTestFinished,
}) => {
  const vault = new InMemoryVaultAdapter();
  const { syncRuntime } = createTestRuntime(vault);
  onTestFinished(() => syncRuntime.dispose());
  vault.seedFile(path, bytes, 10.25);
  await store.upsertEntry(clean);
  await syncRuntime.attachVault(store, "vault-1");
  const write = vi.spyOn(store, "transactEntries");
  const pair = [entryId, path, 7, clean.hash, null, 10.25, bytes.length, 5, 5, v3];
  const json = JSON.stringify({ paired: [pair] });
  const pages = vi
    .spyOn(store, "scanEntries")
    .mockImplementation(async (_, visit) => visit(json, 1));
  const incomplete: [string, number][][] = [
    [[json, 2]],
    [
      [json, 1],
      [json, 1],
    ],
    [
      [json, 1],
      ["[]", 0],
    ],
    [[json, 1.5]],
    [[json, 2 ** 32 + 1]],
    [[json, NaN]],
    [],
  ];
  for (const bad of incomplete) {
    await syncRuntime.reconcileOnce();
    pages.mockImplementationOnce(async (_, visit) => {
      for (const [text, total] of bad) visit(text, total);
    });
    await expect(syncRuntime.reconcileOnce()).rejects.toThrow("Incomplete sync entry snapshot");
  }
  for (const invalid of [
    json.replace('"length":4', '"length":-1'),
    json.replace(path, "\uD800.md"),
  ]) {
    await syncRuntime.reconcileOnce();
    pages.mockImplementationOnce(async (_, visit) => visit(invalid, 1));
    await expect(syncRuntime.reconcileOnce()).rejects.toThrow("Invalid sync entry batch");
  }
  pages.mockImplementationOnce(async (_, visit) => {
    visit(json, 1);
    expect(() => visit("invalid", 1)).toThrow("Invalid sync entry batch");
  });
  await expect(syncRuntime.reconcileOnce()).rejects.toThrow("Incomplete sync entry snapshot");
  await syncRuntime.reconcileOnce();
  expect(write).not.toHaveBeenCalled();
});
