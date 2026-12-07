import { describe, expect, vi } from "vitest";
import { createBlobClient, encryptedBlobs } from "../test-support/remote/blob-client";
import { createTestContentRuntime } from "../test-support/fixtures/content-runtime";
import { testSession } from "../test-support/remote/realtime-session";
import { it } from "../test-support/memory/store-test";
import { encryptTestMetadata, syncedEntry, testFile, TEST_VAULT_KEY } from "../test-support/fixtures/sync";
import { hashBytes } from "../content/content";
import type { EntryVersion } from "../remote/realtime/protocol";
import { bindHistory } from "./io";
import { lazyOperations } from "../wasm/runtime";
import type { HistoryDeps, SyncVersionHistoryStore } from "./contracts";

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
    await store.applyLocalState({
      entryId: "entry-local",
      path: "local-only.md",
      blobId: "blob-local",
      hash: "hash-local",
      deleted: false,
      updatedAt: Date.now(),
      localMtime: null,
      localSize: null,
    });
    const withRealtimeSession = vi.fn();
    const service = createService(store, { withRealtimeSession });

    await expect(service.listEntryVersionsForPath("local-only.md", null, 25)).resolves.toBeNull();
    expect(withRealtimeSession).not.toHaveBeenCalled();
  });

  it("rejects a history page for a different active entry", async ({ store }) => {
    await store.upsertEntry(activeEntry);
    const session = testSession({ listEntryVersions: deletedHistory() });
    const service = createService(store, { withRealtimeSession: work => work(session) });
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
      withRealtimeSession: async (work) => await work(testSession({ listDeletedEntries })),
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
    const pullOnce = vi.fn();
    const service = createService(store, {
      pullOnce,
      withRealtimeSession: async (work) => await work(session),
    });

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
    expect(pullOnce).toHaveBeenCalledWith(session);
  });

  it("propagates transport errors without resubmitting the restore or starting a recovery pull", async ({ store }) => {
    const version = await createEntryVersion({ entryId: "entry-deleted" });
    const error = new Error("Connection closed");
    const restoreEntryVersions = vi.fn().mockRejectedValue(error);
    const session = testSession({ listEntryVersions: deletedHistory(version), restoreEntryVersions });
    const recoverUnconfirmedRestore = vi.fn();
    const service = createService(store, { recoverUnconfirmedRestore, withRealtimeSession: work => work(session) });
    await expect(service.restoreDeletedEntries([{ entryId: "entry-deleted", revision: 3 }])).rejects.toBe(error);
    expect(restoreEntryVersions).toHaveBeenCalledOnce();
    expect(recoverUnconfirmedRestore).not.toHaveBeenCalled();
  });

  it("requests one recovery pull when a restore confirmation is missing", async ({ store }) => {
    const version = await createEntryVersion({ entryId: "entry-deleted" });
    const restoreEntryVersions = vi.fn(async () => ({ cursor: 4, results: [] }));
    const session = testSession({
      listEntryVersions: deletedHistory(version),
      restoreEntryVersions,
    });
    const pullOnce = vi.fn();
    const recoverUnconfirmedRestore = vi.fn();
    const service = createService(store, {
      pullOnce,
      recoverUnconfirmedRestore,
      withRealtimeSession: work => work(session),
    });
    await expect(service.restoreDeletedEntries([{ entryId: "entry-deleted", revision: 3 }]))
      .rejects.toThrow("Restore results do not match");
    expect(restoreEntryVersions).toHaveBeenCalledOnce();
    expect(recoverUnconfirmedRestore).toHaveBeenCalledExactlyOnceWith(session);
    expect(pullOnce).not.toHaveBeenCalled();
  });

  it.for([
    { entryId: "other" },
    { restoredFromVersionId: "other" },
    { restoredFromRevision: 1 },
    { revision: 5 },
    { revision: Number.NaN },
  ])("requests recovery and reports a mismatched active restore (%o)", async (mismatch, { store }) => {
    await store.upsertEntry(activeEntry);
    const session = testSession({
      restoreEntryVersion: async () => ({
        entryId: "entry-active", restoredFromVersionId: "version-old", restoredFromRevision: 2,
        revision: 4, cursor: 4, ...mismatch,
      }),
    });
    const pullOnce = vi.fn();
    const recoverUnconfirmedRestore = vi.fn();
    const service = createService(store, { pullOnce, recoverUnconfirmedRestore, withRealtimeSession: work => work(session) });
    await expect(service.restoreEntryVersionForPath("Folder/active.md", await createEntryVersion()))
      .rejects.toThrow("Restore confirmation does not match");
    expect(recoverUnconfirmedRestore).toHaveBeenCalledExactlyOnceWith(session);
    expect(pullOnce).not.toHaveBeenCalled();
  });

  it("preserves the confirmation error if the recovery pull also fails", async ({ store }) => {
    const version = await createEntryVersion({ entryId: "entry-deleted" });
    const session = testSession({
      listEntryVersions: deletedHistory(version),
      restoreEntryVersions: async () => ({ cursor: 4, results: [] }),
    });
    const pullError = new Error("offline");
    const recoverUnconfirmedRestore = vi.fn().mockRejectedValue(pullError);
    const service = createService(store, { recoverUnconfirmedRestore, withRealtimeSession: work => work(session) });
    await expect(service.restoreDeletedEntries([{ entryId: "entry-deleted", revision: 3 }]))
      .rejects.toMatchObject({ message: expect.stringContaining("Restore results do not match"), pullError });
    expect(recoverUnconfirmedRestore).toHaveBeenCalledOnce();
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
    const pullOnce = vi.fn();
    const recoverUnconfirmedRestore = vi.fn();
    const service = createService(store, { pullOnce, recoverUnconfirmedRestore, withRealtimeSession: work => work(session) });
    await expect(service.restoreDeletedEntries([{ entryId: "entry-deleted", revision: 3 }])).resolves.toEqual({
      restored: 0, failures: [{ entryId: "entry-deleted", message: "revision changed" }],
    });
    expect(pullOnce).not.toHaveBeenCalled();
    expect(recoverUnconfirmedRestore).not.toHaveBeenCalled();
  });

  it.for([
    { results: [] },
    { results: [{ status: "accepted" as const, entryId: "other" }] },
  ])("rejects incomplete or mismatched purge confirmations (%o)", async (reply, { store }) => {
    const session = testSession({
      purgeDeletedEntries: async () => reply,
    });
    const service = createService(store, { withRealtimeSession: work => work(session) });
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
      withRealtimeSession: async (work) => await work(testSession({ purgeDeletedEntries })),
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
    const pullOnce = vi.fn();
    const service = createService(store, {
      pullOnce,
      withRealtimeSession: async (work) => await work(session),
    });

    await expect(
      service.restoreDeletedEntries([
        { entryId: "entry-bad", revision: 3 },
        { entryId: "entry-good", revision: 3 },
      ]),
    ).resolves.toMatchObject({ restored: 1, failures: [{ entryId: "entry-bad" }] });

    expect(restoreEntryVersions).toHaveBeenCalledWith([
      expect.objectContaining({ entryId: "entry-good", versionId: "version-good" }),
    ]);
    expect(pullOnce).toHaveBeenCalledWith(session);
  });

  it("blocks active file version restore while the entry has local changes", async ({ store }) => {
    await store.upsertEntry(activeEntry);
    await store.markEntryDirty({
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
    const service = createService(store, { withRealtimeSession: async (work) => await work(session) });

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

  for (const [format, mimeType, signature] of [
    ["PNG", "image/png", [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]],
    ["JPEG", "image/jpeg", [0xff, 0xd8, 0xff]],
    ["GIF87a", "image/gif", [71, 73, 70, 56, 55, 97]],
    ["GIF89a", "image/gif", [71, 73, 70, 56, 57, 97]],
    ["WebP", "image/webp", [82, 73, 70, 70, 255, 0, 128, 0, 87, 69, 66, 80]],
    ["AVIF", "image/avif", [0, 0, 0, 32, 102, 116, 121, 112, 97, 118, 105, 102]],
  ] as const) {
    it(`previews verified ${format} bytes regardless of extension`, async ({ store }) => {
      await store.upsertEntry({ ...activeEntry, path: "Images/photo.png" });
      const bytes = new Uint8Array(signature);
      const version = await createEntryVersion({ path: "Images/photo.png", bytes });
      const blobClient = await encryptedBlobs({ "blob-old": bytes });
      const service = createService(store, { blobClient });

      await expect(service.previewEntryVersionForPath("Images/photo.png", version)).resolves.toEqual({
        status: "image",
        path: "Images/photo.png",
        reason: "before_delete",
        capturedAt: 200,
        mimeType,
        bytes,
      });
    });
  }

  it("stops a deleted preview when the server repeats a page cursor", async ({ store }) => {
    const cursor = { capturedAt: 300, versionId: "version-delete" };
    let pages = 0;
    const session = testSession({
      listEntryVersions: async ({ entryId }) => {
        if (++pages > 2) throw new Error("unexpected extra page");
        return { entryId, versions: [deletedVersion], hasMore: true, nextBefore: cursor };
      },
    });
    const service = createService(store, { withRealtimeSession: work => work(session) });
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
      withRealtimeSession: async (work) => await work(session),
    });

    await expect(service.previewDeletedEntry("entry-deleted", "Folder/deleted.md")).resolves.toEqual(
      expect.objectContaining({ status: "text", path: "Folder/deleted.md", text: body }),
    );
  });

  it("returns unavailable preview when a deleted file has no upsert version", async ({ store }) => {
    await store.upsertEntry(deletedEntry);
    const session = testSession({ listEntryVersions: deletedHistory() });
    const service = createService(store, { withRealtimeSession: async (work) => await work(session) });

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
    const service = createService(store, { withRealtimeSession: async (work) => await work(session) });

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
    const pullOnce = vi.fn();
    const service = createService(store, {
      pullOnce,
      withRealtimeSession: async (work) => await work(session),
    });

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
    expect(pullOnce).toHaveBeenCalledWith(session);
  });
});

function createService(
  store: SyncVersionHistoryStore,
  overrides: Partial<HistoryDeps> = {},
) {
  return bindHistory(lazyOperations(), {
    contentRuntime: createTestContentRuntime(),
    getSyncToken: async () => ({
      token: "sync-token",
      vaultId: "vault-1",
      localVaultId: "local-vault-1",
      expiresAt: Date.now() + 60_000,
    }),
    getStore: () => store,
    getRemoteVaultKey: () => TEST_VAULT_KEY,
    blobClient: createBlobClient({}),
    withRealtimeSession: async (work) => await work(testSession({})),
    runLocalMutationWork: async (work) => await work(),
    pullOnce: vi.fn(),
    recoverUnconfirmedRestore: vi.fn(),
    ...overrides,
  });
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
