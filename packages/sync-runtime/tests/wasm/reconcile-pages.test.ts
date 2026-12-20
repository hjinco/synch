import { expect, vi } from "bun:test";
import { encodeUtf8, hashBytes } from "@synch/sync-runtime/content";
import type { RevisionInfo } from "@synch/sync-runtime/store";
import { applyLocalState } from "../support/entries";
import { syncedEntry } from "../support/fixtures/sync";
import { it } from "../support/memory/store-test";
import { createScan } from "../support/scenarios/operations";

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
