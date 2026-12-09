import { describe, expect, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../test-support/clock/deferred";
import { encryptedBlobs } from "../../test-support/remote/blob-client";
import { testSession } from "../../test-support/remote/realtime-session";
import { it } from "../../test-support/memory/store-test";
import { encryptTestMetadata, syncedEntry, testFile } from "../../test-support/fixtures/sync";
import { hashBytes } from "../../content/content";
import type { EntryVersion } from "../../history-contracts";
import { SyncRealtimeClient } from "../../remote/realtime/client";
import { SyncBlobClient } from "../../remote/transfer/blob-client";
import type { SyncRealtimeSession } from "../../realtime-contracts";
import type { SyncStore } from "../../store/ports";
import { InMemoryVaultAdapter } from "../../test-support/memory/in-memory-vault-adapter";
import { createTestRuntime } from "./runtime-helpers";
import { applyLocalState, markEntryDirty } from "../../test-support/entries";

const activeEntry = syncedEntry({
  ...testFile("active"),
  revision: 3,
  blobId: "blob-current",
  hash: "hash-current",
  updatedAt: 30,
});
const deletedEntry = syncedEntry({
  entryId: "entry-deleted",
  path: "Folder/deleted.md",
  revision: 3,
  blobId: null,
  hash: null,
  deleted: true,
  updatedAt: 30,
});
const deletedVersion = {
  versionId: "version-delete",
  sourceRevision: 3,
  op: "delete",
  blobId: null,
  encryptedMetadata: "delete-metadata",
  reason: "before_restore",
  capturedAt: 300,
} as const;
function deletedHistory(...versions: EntryVersion[]) {
  return async () => ({
    entryId: "entry-deleted",
    versions: [deletedVersion, ...versions],
    hasMore: false,
    nextBefore: null,
  });
}

describe("Version history", () => {
  it("does not request remote history for local-only entries", async ({ store }) => {
    await applyLocalState(store, {
      entryId: "entry-local",
      path: "local-only.md",
      blobId: "blob-local",
      hash: "hash-local",
      deleted: false,
      updatedAt: Date.now(),
      localMtime: null,
      localSize: null,
    });
    const open = vi.fn();
    const service = createService(store, { open });

    await expect(service.listEntryVersionsForPath("local-only.md", null, 25)).resolves.toBeNull();
    expect(open).not.toHaveBeenCalled();
  });

  it("rejects a history page for a different active entry", async ({ store }) => {
    await store.upsertEntry(activeEntry);
    const session = testSession({ listEntryVersions: deletedHistory() });
    const service = createService(store, { session });
    await expect(service.listEntryVersionsForPath("Folder/active.md", null, 25))
      .rejects.toThrow("different entry");
  });

  it("lists server deleted entries as decrypted pages", async ({ store }) => {
    const encryptedMetadata = await encryptTestMetadata({
      entryId: "entry-deleted",
      revision: 3,
      op: "delete",
      blobId: null,
      path: "Folder/deleted.md",
      hash: null,
    });
    const listDeletedEntries = vi.fn(async () => ({
      entries: [{ entryId: "entry-deleted", revision: 3, encryptedMetadata, deletedAt: 30 }],
      hasMore: true,
      nextBefore: { deletedAt: 30, entryId: "entry-deleted" },
    }));
    const service = createService(store, {
      session: testSession({ listDeletedEntries }),
    });

    await expect(service.listDeletedEntries({ deletedAt: 40, entryId: "entry-before" }, 25)).resolves.toEqual(
      {
        entries: [{ entryId: "entry-deleted", path: "Folder/deleted.md", revision: 3, deletedAt: 30 }],
        hasMore: true,
        nextBefore: { deletedAt: 30, entryId: "entry-deleted" },
      },
    );
    expect(listDeletedEntries).toHaveBeenCalledWith({
      before: { deletedAt: 40, entryId: "entry-before" },
      limit: 25,
    });
  });

  it("restores deleted entries from their newest upsert version", async ({ store }) => {
    const versionMetadata = await encryptTestMetadata({
      entryId: "entry-deleted",
      revision: 2,
      op: "upsert",
      blobId: "blob-old",
      path: "Folder/deleted.md",
      hash: "hash-old",
    });
    const restoreEntryVersions = vi.fn(async () => ({
      cursor: 4,
      results: [
        {
          status: "accepted" as const,
          entryId: "entry-deleted",
          restoredFromVersionId: "version-old",
          restoredFromRevision: 2,
          cursor: 4,
          revision: 4,
        },
      ],
    }));
    const session = testSession({
      listEntryVersions: deletedHistory({
        versionId: "version-old",
        sourceRevision: 2,
        op: "upsert",
        blobId: "blob-old",
        encryptedMetadata: versionMetadata,
        reason: "before_delete",
        capturedAt: 200,
      }),
      restoreEntryVersions,
    });
    const service = createService(store, { session });

    await expect(service.restoreDeletedEntries([{ entryId: "entry-deleted", revision: 3 }])).resolves.toEqual(
      { restored: 1, failures: [] },
    );

    expect(restoreEntryVersions).toHaveBeenCalledWith([
      expect.objectContaining({
        entryId: "entry-deleted",
        versionId: "version-old",
        baseRevision: 3,
        op: "upsert",
        blobId: "blob-old",
      }),
    ]);
    expect(session.listEntryStates).toHaveBeenCalledOnce();
  });

  it("propagates transport errors without resubmitting the restore or starting a recovery pull", async ({ store }) => {
    const version = await createEntryVersion({ entryId: "entry-deleted" });
    const error = new Error("Connection closed");
    const restoreEntryVersions = vi.fn().mockRejectedValue(error);
    const session = testSession({ listEntryVersions: deletedHistory(version), restoreEntryVersions });
    const service = createService(store, { session });
    await expect(service.restoreDeletedEntries([{ entryId: "entry-deleted", revision: 3 }])).rejects.toBe(error);
    expect(restoreEntryVersions).toHaveBeenCalledOnce();
    expect(session.listEntryStates).not.toHaveBeenCalled();
  });

  it("requests one recovery pull when a restore confirmation is missing", async ({ store }) => {
    const version = await createEntryVersion({ entryId: "entry-deleted" });
    const restoreEntryVersions = vi.fn(async () => ({ cursor: 4, results: [] }));
    const session = testSession({
      listEntryVersions: deletedHistory(version),
      restoreEntryVersions,
    });
    const service = createService(store, { session });
    await expect(service.restoreDeletedEntries([{ entryId: "entry-deleted", revision: 3 }]))
      .rejects.toThrow("Restore results do not match");
    expect(restoreEntryVersions).toHaveBeenCalledOnce();
    expect(session.listEntryStates).toHaveBeenCalledOnce();
  });

  it("recovers when a non-finite revision crosses the WASM boundary", async ({ store }) => {
    await store.upsertEntry(activeEntry);
    const session = testSession({
      restoreEntryVersion: async () => ({
        entryId: "entry-active", restoredFromVersionId: "version-old", restoredFromRevision: 2,
        revision: Number.NaN, cursor: 4,
      }),
    });
    const service = createService(store, { session });
    await expect(service.restoreEntryVersionForPath("Folder/active.md", await createEntryVersion()))
      .rejects.toThrow("Restore confirmation does not match");
    expect(session.listEntryStates).toHaveBeenCalledOnce();
  });

  it("preserves the confirmation error if the recovery pull also fails", async ({ store }) => {
    const version = await createEntryVersion({ entryId: "entry-deleted" });
    const session = testSession({
      listEntryVersions: deletedHistory(version),
      restoreEntryVersions: async () => ({ cursor: 4, results: [] }),
    });
    const pullError = new Error("offline");
    const service = createService(store, { session });
    vi.mocked(session.listEntryStates).mockRejectedValueOnce(pullError);
    await expect(service.restoreDeletedEntries([{ entryId: "entry-deleted", revision: 3 }]))
      .rejects.toMatchObject({ message: expect.stringContaining("Restore results do not match"), pullError });
    expect(session.listEntryStates).toHaveBeenCalledOnce();
  });

  it("keeps a rejected restore as a per-file failure without pulling", async ({ store }) => {
    const version = await createEntryVersion({ entryId: "entry-deleted" });
    const session = testSession({
      listEntryVersions: deletedHistory(version),
      restoreEntryVersions: async () => ({
        cursor: 4,
        results: [{
          status: "rejected", entryId: "entry-deleted", versionId: version.versionId,
          code: "stale_revision", message: "revision changed",
        }],
      }),
    });
    const service = createService(store, { session });
    await expect(service.restoreDeletedEntries([{ entryId: "entry-deleted", revision: 3 }])).resolves.toEqual({
      restored: 0, failures: [{ entryId: "entry-deleted", message: "revision changed" }],
    });
    expect(session.listEntryStates).not.toHaveBeenCalled();
  });

  it.for([
    { results: [] },
    { results: [{ status: "accepted" as const, entryId: "other" }] },
  ])("rejects incomplete or mismatched purge confirmations (%o)", async (reply, { store }) => {
    const session = testSession({
      purgeDeletedEntries: async () => reply,
    });
    const service = createService(store, { session });
    await expect(service.purgeDeletedEntries([{ entryId: "entry-deleted", revision: 3 }]))
      .rejects.toThrow("Purge results do not match");
  });

  it("purges deleted entries through the realtime session", async ({ store }) => {
    const purgeDeletedEntries = vi.fn(async () => ({
      results: [
        { status: "accepted" as const, entryId: "entry-purged" },
        {
          status: "rejected" as const,
          entryId: "entry-failed",
          code: "stale_revision",
          message: "expected revision 4 but received 3",
          expectedRevision: 4,
        },
      ],
    }));
    const service = createService(store, {
      session: testSession({ purgeDeletedEntries }),
    });

    await expect(
      service.purgeDeletedEntries([
        { entryId: "entry-purged", revision: 3 },
        { entryId: "entry-failed", revision: 3 },
      ]),
    ).resolves.toEqual({
      purged: 1,
      failures: [{ entryId: "entry-failed", message: "expected revision 4 but received 3" }],
    });
    expect(purgeDeletedEntries).toHaveBeenCalledWith([
      { entryId: "entry-purged", revision: 3 },
      { entryId: "entry-failed", revision: 3 },
    ]);
  });

  it("continues restoring deleted entries when one payload cannot be prepared", async ({ store }) => {
    const goodVersion = await createEntryVersion({
      entryId: "entry-good",
      versionId: "version-good",
      path: "Folder/good.md",
    });
    const restoreEntryVersions = vi.fn(async () => ({
      cursor: 4,
      results: [
        {
          status: "accepted" as const,
          entryId: "entry-good",
          restoredFromVersionId: "version-good",
          restoredFromRevision: 2,
          cursor: 4,
          revision: 4,
        },
      ],
    }));
    const listEntryVersions = vi.fn(async ({ entryId }: { entryId: string }) => ({
      entryId,
      versions:
        entryId === "entry-good"
          ? [goodVersion]
          : [
              {
                versionId: "version-bad",
                sourceRevision: 2,
                op: "upsert" as const,
                blobId: "blob-old",
                encryptedMetadata: "not encrypted metadata",
                reason: "before_delete" as const,
                capturedAt: 200,
              },
            ],
      hasMore: false,
      nextBefore: null,
    }));
    const session = testSession({ listEntryVersions, restoreEntryVersions });
    const service = createService(store, { session });

    await expect(
      service.restoreDeletedEntries([
        { entryId: "entry-bad", revision: 3 },
        { entryId: "entry-good", revision: 3 },
      ]),
    ).resolves.toMatchObject({ restored: 1, failures: [{ entryId: "entry-bad" }] });

    expect(restoreEntryVersions).toHaveBeenCalledWith([
      expect.objectContaining({ entryId: "entry-good", versionId: "version-good" }),
    ]);
    expect(session.listEntryStates).toHaveBeenCalledOnce();
  });

  it("blocks active file version restore while the entry has local changes", async ({ store }) => {
    await store.upsertEntry(activeEntry);
    await markEntryDirty(store, {
      mutationId: "mutation-active",
      entryId: "entry-active",
      op: "upsert",
      baseRevision: 3,
      baseBlobId: "blob-current",
      baseHash: "hash-current",
      blobId: "blob-local",
      hash: "hash-local",
      encryptedMetadata: "local-metadata",
      createdAt: 40,
    });
    const restoreEntryVersion = vi.fn();
    const session = testSession({ restoreEntryVersion });
    const service = createService(store, { session });

    await expect(
      service.restoreEntryVersionForPath("Folder/active.md", await createEntryVersion()),
    ).rejects.toThrow();
    expect(restoreEntryVersion).not.toHaveBeenCalled();
  });

  it("previews an active upsert version as verified text", async ({ store }) => {
    await store.upsertEntry(activeEntry);
    const body = "old body\nwith two lines";
    const version = await createEntryVersion({ body });
    const blobClient = await encryptedBlobs({ "blob-old": body });
    const service = createService(store, { blobClient });

    await expect(service.previewEntryVersionForPath("Folder/active.md", version)).resolves.toEqual({
      status: "text",
      path: "Folder/active.md",
      reason: "before_delete",
      capturedAt: 200,
      text: body,
    });
  });

  it("returns verified image bytes even when the extension differs", async ({ store }) => {
    await store.upsertEntry({ ...activeEntry, path: "Images/photo.png" });
    const bytes = new Uint8Array([0xff, 0xd8, 0xff]);
    const version = await createEntryVersion({ path: "Images/photo.png", bytes });
    const blobClient = await encryptedBlobs({ "blob-old": bytes });
    const service = createService(store, { blobClient });
    await expect(service.previewEntryVersionForPath("Images/photo.png", version)).resolves.toEqual({
      status: "image",
      path: "Images/photo.png",
      reason: "before_delete",
      capturedAt: 200,
      mimeType: "image/jpeg",
      bytes,
    });
  });

  it("keeps invalid UTF-8 unavailable after verifying the download", async ({ store }) => {
    await store.upsertEntry(activeEntry);
    const bytes = new Uint8Array([0xff, 0x00]);
    const version = await createEntryVersion({ bytes });
    const service = createService(store, { blobClient: await encryptedBlobs({ "blob-old": bytes }) });
    await expect(service.previewEntryVersionForPath("Folder/active.md", version)).resolves.toMatchObject({
      status: "unavailable", message: "This version is not a UTF-8 text file.",
    });
  });

  it("rejects invalid UTF-16 before a path can resolve to a different file in WASM", async ({ store }) => {
    await store.upsertEntry({ ...activeEntry, path: "\ufffd.md" });
    const open = vi.fn();
    const service = createService(store, { open });
    await expect(service.restoreEntryVersionForPath("\ud800.md", await createEntryVersion()))
      .rejects.toThrow("Invalid Unicode in vault path");
    expect(open).not.toHaveBeenCalled();
  });

  it("stops a deleted preview when the server repeats a page cursor", async ({ store }) => {
    const cursor = { capturedAt: 300, versionId: "version-delete" };
    let pages = 0;
    const session = testSession({
      listEntryVersions: async ({ entryId }) => {
        if (++pages > 2) throw new Error("unexpected extra page");
        return { entryId, versions: [deletedVersion], hasMore: true, nextBefore: cursor };
      },
    });
    const service = createService(store, { session });
    await expect(service.previewDeletedEntry("entry-deleted", "deleted.md"))
      .rejects.toThrow("cursor that did not advance");
    expect(pages).toBe(2);
  });

  it("follows tied history cursors to preview the newest upsert after deletions", async ({ store }) => {
    await store.upsertEntry(deletedEntry);
    const body = "deleted body";
    const version = await createEntryVersion({ entryId: "entry-deleted", path: "Folder/deleted.md", body });
    const cursor = { capturedAt: deletedVersion.capturedAt, versionId: deletedVersion.versionId };
    const older = { ...cursor, versionId: "a" };
    let page = 0;
    const session = testSession({
      listEntryVersions: async ({ entryId, before }) => {
        if (page++ === 0) {
          expect(before).toBeNull();
          return { entryId, versions: [deletedVersion], hasMore: true, nextBefore: cursor };
        }
        if (page === 2) {
          expect(before).toEqual(cursor);
          return { entryId, versions: [{ ...deletedVersion, ...older }], hasMore: true, nextBefore: older };
        }
        expect(before).toEqual(older);
        return { entryId, versions: [version], hasMore: false, nextBefore: null };
      },
    });
    const service = createService(store, {
      blobClient: await encryptedBlobs({ "blob-old": body }),
      session,
    });

    await expect(service.previewDeletedEntry("entry-deleted", "Folder/deleted.md")).resolves.toEqual(
      expect.objectContaining({ status: "text", path: "Folder/deleted.md", text: body }),
    );
  });

  it("returns unavailable preview when a deleted file has no upsert version", async ({ store }) => {
    await store.upsertEntry(deletedEntry);
    const session = testSession({ listEntryVersions: deletedHistory() });
    const service = createService(store, { session });

    await expect(service.previewDeletedEntry("entry-deleted", "Folder/deleted.md")).resolves.toMatchObject({
      status: "unavailable",
      path: "Folder/deleted.md",
      reason: null,
      capturedAt: null,
      message: expect.any(String),
    });
  });

  it("returns unavailable preview for a version without a blob", async ({ store }) => {
    await store.upsertEntry(activeEntry);
    const service = createService(store);

    await expect(
      service.previewEntryVersionForPath("Folder/active.md", {
        versionId: "version-delete",
        sourceRevision: 2,
        op: "delete",
        blobId: null,
        encryptedMetadata: "delete-metadata",
        reason: "before_delete",
        capturedAt: 200,
      }),
    ).resolves.toMatchObject({
      status: "unavailable",
      path: "Folder/active.md",
      reason: "before_delete",
      capturedAt: 200,
      message: expect.any(String),
    });
  });

  it("rejects active preview when the downloaded blob hash mismatches metadata", async ({ store }) => {
    await store.upsertEntry(activeEntry);
    const version = await createEntryVersion({ body: "expected body" });
    const service = createService(store, {
      blobClient: await encryptedBlobs({ "blob-old": "different body" }),
    });

    await expect(service.previewEntryVersionForPath("Folder/active.md", version)).rejects.toThrow();
  });

  it("rejects active preview when blob download fails", async ({ store }) => {
    await store.upsertEntry(activeEntry);
    const version = await createEntryVersion();
    const service = createService(store, {
      blobClient: {
        async downloadBlob() {
          throw new Error("download failed");
        },
      },
    });

    await expect(service.previewEntryVersionForPath("Folder/active.md", version)).rejects.toThrow(
      "download failed",
    );
  });

  it("throws when a deleted entry has no restorable upsert version", async ({ store }) => {
    await store.upsertEntry(deletedEntry);
    const restoreEntryVersions = vi.fn();
    const session = testSession({ listEntryVersions: deletedHistory(), restoreEntryVersions });
    const service = createService(store, { session });

    await expect(
      service.restoreDeletedEntries([{ entryId: "entry-deleted", revision: 3 }]),
    ).resolves.toMatchObject({
      restored: 0,
      failures: [{ entryId: "entry-deleted", message: expect.any(String) }],
    });
    expect(restoreEntryVersions).not.toHaveBeenCalled();
  });

  it("restores a selected active file version and pulls the restored state", async ({ store }) => {
    await store.upsertEntry(activeEntry);
    const restoreEntryVersion = vi.fn(async () => ({
      entryId: "entry-active",
      restoredFromVersionId: "version-old",
      restoredFromRevision: 2,
      cursor: 4,
      revision: 4,
    }));
    const session = testSession({ restoreEntryVersion });
    const service = createService(store, { session });

    await service.restoreEntryVersionForPath("Folder/active.md", await createEntryVersion());

    expect(restoreEntryVersion).toHaveBeenCalledWith(
      expect.objectContaining({
        entryId: "entry-active",
        versionId: "version-old",
        baseRevision: 3,
        op: "upsert",
        blobId: "blob-old",
      }),
    );
    expect(session.listEntryStates).toHaveBeenCalledOnce();
  });
});

describe("History sessions", () => {
  function setup(store: SyncStore) {
    const sessions: SyncRealtimeSession[] = [];
    const opening = vi.fn(async () => {});
    const read = vi.fn(async (_session: SyncRealtimeSession) => {});
    const runtime = createService(store, {
      async open() {
        await opening();
        const session = testSession({
          close: vi.fn(),
          async listDeletedEntries() {
            await read(session);
            return { entries: [], hasMore: false, nextBefore: null };
          },
        });
        sessions.push(session);
        return session;
      },
    });
    return { runtime, sessions, opening, read, list: () => runtime.listDeletedEntries(null, 25) };
  }

  it("rejects restores after disposal before scanning or opening a session", async ({ store }) => {
    const vault = new InMemoryVaultAdapter();
    const list = vi.spyOn(vault, "listFiles");
    const { syncRuntime } = createTestRuntime(vault);
    syncRuntime.setStore(store);
    syncRuntime.invalidateDeviceFileRules();
    await syncRuntime.dispose();
    await expect(syncRuntime.restoreDeletedEntries([])).rejects.toThrow("disposed");
    expect(list).not.toHaveBeenCalled();
  });

  it("does not start a restore after disposal during its required scan", async ({ store }) => {
    const vault = new InMemoryVaultAdapter();
    const listing = createDeferred();
    const release = createDeferred();
    vi.spyOn(vault, "listFiles").mockImplementationOnce(async () => {
      listing.resolve();
      await release.promise;
      return [];
    });
    const { syncRuntime } = createTestRuntime(vault);
    syncRuntime.setStore(store);
    syncRuntime.invalidateDeviceFileRules();
    const open = vi.spyOn(SyncRealtimeClient.prototype, "openSession");
    try {
      const restore = expect(syncRuntime.restoreDeletedEntries([])).rejects.toThrow("disposed");
      await listing.promise;
      const shutdown = syncRuntime.dispose();
      release.resolve();
      await Promise.all([restore, shutdown]);
      expect(open).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      open.mockRestore();
      await syncRuntime.dispose();
    }
  });

  it("closes a history socket that arrives after cancellation exactly once", async ({ store }) => {
    const { runtime, sessions, opening, read, list } = setup(store);
    const finish = createDeferred();
    opening.mockImplementationOnce(() => finish.promise);
    const request = list();
    await vi.waitFor(() => expect(opening).toHaveBeenCalledOnce());
    runtime.stopAutoSync();
    finish.resolve();
    await expect(request).rejects.toThrow("Sync session was stopped.");
    expect(read).not.toHaveBeenCalled();
    expect(sessions[0].close).toHaveBeenCalledOnce();
  });

  it("closes a paused history query without starting sync", async ({ store }) => {
    const { runtime, sessions, list } = setup(store);
    await list();
    expect(sessions[0].close).toHaveBeenCalledOnce();
    runtime.notifyLocalChange();
    expect(await runtime.syncNow()).toBe(false);
    expect(sessions).toHaveLength(1);
  });

  it("finishes queued history reads before starting sync even if the first fails", async ({ store }) => {
    const { runtime, sessions, read, list } = setup(store);
    const release = createDeferred();
    read.mockImplementationOnce(async () => {
      await release.promise;
      throw new Error("history read failed");
    });
    const first = expect(list()).rejects.toThrow("history read failed");
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    const second = list();
    const starting = runtime.startAutoSync();
    const active = list();
    expect(sessions).toHaveLength(1);
    release.resolve();
    await Promise.all([first, second, starting, active]);
    expect(read.mock.calls.map(([socket]) => socket)).toEqual(sessions);
    expect(sessions).toHaveLength(3);
    expect(sessions[0].close).toHaveBeenCalledOnce();
    expect(sessions[1].close).toHaveBeenCalledOnce();
    expect(sessions[2].close).not.toHaveBeenCalled();
  });

  it("waits for a stopped auto-sync handshake before opening paused history", async ({ store }) => {
    const { runtime, sessions, opening, read, list } = setup(store);
    const release = createDeferred();
    opening.mockImplementationOnce(() => release.promise);
    const starting = runtime.startAutoSync();
    await vi.waitFor(() => expect(opening).toHaveBeenCalledOnce());
    runtime.stopAutoSync("auto-sync");
    read.mockImplementationOnce(async () => { expect(sessions[0].close).toHaveBeenCalledOnce(); });
    const history = list();
    expect(opening).toHaveBeenCalledOnce();
    release.resolve();
    await Promise.all([starting, history]);
    expect(opening).toHaveBeenCalledTimes(2);
  });

  it("rejects queued history from the previous store attachment and accepts fresh requests", async ({ store }) => {
    const { runtime, sessions, opening, read, list } = setup(store);
    const release = createDeferred();
    opening.mockImplementationOnce(() => release.promise);
    const first = list();
    await vi.waitFor(() => expect(opening).toHaveBeenCalledOnce());
    const queued = list();
    const stale = [first, queued].map(request => expect(request).rejects.toThrow("Sync store changed"));
    runtime.detachStore();
    runtime.setStore(store);
    const fresh = list();
    release.resolve();
    await Promise.all([...stale, fresh]);
    expect(sessions).toHaveLength(2);
    expect(sessions[0].close).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledExactlyOnceWith(sessions[1]);
  });

  it("cancels queued history before admitting a new connection", async ({ store }) => {
    const { runtime, sessions, read, list } = setup(store);
    const release = createDeferred();
    read.mockImplementationOnce(() => release.promise);
    const first = list();
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    const queued = list();
    const canceled = [first, queued].map(request => expect(request).rejects.toThrow("Sync session was stopped."));
    runtime.stopAutoSync();
    expect(sessions[0].close).toHaveBeenCalledOnce();
    const next = list();
    release.resolve();
    await Promise.all([...canceled, next]);
    expect(sessions).toHaveLength(2);
    expect(read).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenLastCalledWith(sessions[1]);
    expect(sessions[0].close).toHaveBeenCalledOnce();
  });
});

function createService(store: SyncStore, options: {
  session?: SyncRealtimeSession;
  blobClient?: Pick<SyncBlobClient, "downloadBlob">;
  open?: () => Promise<SyncRealtimeSession>;
} = {}) {
  const { syncRuntime } = createTestRuntime(new InMemoryVaultAdapter());
  syncRuntime.setStore(store);
  const session = options.session ?? testSession();
  session.listEntryStates = vi.fn(async () => ({
    targetCursor: 0, totalEntries: 0, hasMore: false, nextAfter: null, entries: [],
  }));
  const open = vi.spyOn(SyncRealtimeClient.prototype, "openSession")
    .mockImplementation(options.open ?? (async () => session));
  const download = options.blobClient && vi.spyOn(SyncBlobClient.prototype, "downloadBlob")
    .mockImplementation(options.blobClient.downloadBlob);
  onTestFinished(async () => {
    open.mockRestore();
    download?.mockRestore();
    await syncRuntime.dispose();
  });
  return syncRuntime;
}

async function createEntryVersion({
  entryId = "entry-active",
  sourceRevision = 2,
  versionId = "version-old",
  path = "Folder/active.md",
  body = "old body",
  bytes = new TextEncoder().encode(body),
}: {
  entryId?: string;
  sourceRevision?: number;
  versionId?: string;
  path?: string;
  body?: string;
  bytes?: Uint8Array;
} = {}) {
  return {
    versionId,
    sourceRevision,
    op: "upsert",
    blobId: "blob-old",
    encryptedMetadata: await encryptTestMetadata({
      entryId,
      revision: sourceRevision,
      op: "upsert",
      blobId: "blob-old",
      path,
      hash: await hashBytes(bytes),
    }),
    reason: "before_delete",
    capturedAt: 200,
  } as const;
}
