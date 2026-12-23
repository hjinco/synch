import { attachTestStore } from "../support/platform";
import { describe, expect, onTestFinished, vi } from "bun:test";
import { createDeferred } from "../support/clock/deferred";
import { encryptedBlobs } from "../support/remote/blob-client";
import { testSession } from "../support/remote/realtime-session";
import { it } from "../support/memory/store-test";
import { encryptTestMetadata, syncedEntry, testFile } from "../support/fixtures/sync";
import { hashBytes } from "@synch/sync-runtime/content";
import type { EntryVersion } from "@synch/sync-runtime";
import { SyncRealtimeClient } from "../../src/transport/realtime/client";
import { SyncBlobClient } from "../../src/transport/transfer/blob-client";
import type { SyncRealtimeSession } from "../support/remote/session-contracts";
import type { SyncStore } from "@synch/sync-runtime/store";
import { InMemoryVaultAdapter } from "../support/memory/in-memory-vault-adapter";
import { createTestRuntime } from "./runtime-helpers";

const activeEntry = syncedEntry({
  ...testFile("active"),
  revision: 3,
  blobId: "blob-current",
  hash: "hash-current",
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
  it("returns local and server restore failures together through Wasm", async ({ store }) => {
    const good = await createEntryVersion({ entryId: "good" });
    const stale = await createEntryVersion({ entryId: "stale" });
    const restoreEntryVersions = async () => ({
      cursor: 4,
      results: [
        {
          status: "accepted" as const,
          entryId: "good",
          restoredFromVersionId: good.versionId,
          restoredFromRevision: 2,
          cursor: 4,
          revision: 4,
        },
        {
          status: "rejected" as const,
          entryId: "stale",
          versionId: stale.versionId,
          code: "stale_revision",
          message: "revision changed",
        },
      ],
    });
    const session = testSession({
      listEntryVersions: async ({ entryId }) => ({
        entryId,
        versions: [deletedVersion, entryId === "stale" ? stale : good],
        hasMore: false,
        nextBefore: null,
      }),
      restoreEntryVersions,
    });
    const service = await createService(store, { session });

    // A local authentication error and a server rejection both cross Wasm as failure messages.
    const entries = ["wrong", "good", "stale"].map((entryId) => ({ entryId, revision: 3 }));
    await expect(service.restoreDeletedEntries(entries)).resolves.toEqual({
      restored: 1,
      failures: [
        { entryId: "wrong", message: expect.any(String) },
        { entryId: "stale", message: "revision changed" },
      ],
    });
  });

  it("preserves the original JS restore transport error", async ({ store }) => {
    const version = await createEntryVersion({ entryId: "entry-deleted" });
    const error = new Error("Connection closed");
    const restoreEntryVersions = vi.fn().mockRejectedValue(error);
    const session = testSession({
      listEntryVersions: deletedHistory(version),
      restoreEntryVersions,
    });
    const service = await createService(store, { session });
    await expect(
      service.restoreDeletedEntries([{ entryId: "entry-deleted", revision: 3 }]),
    ).rejects.toBe(error);
  });

  it("recovers when a non-finite revision crosses the WASM boundary", async ({ store }) => {
    await store.upsertEntry(activeEntry);
    const session = testSession({
      restoreEntryVersion: async () => ({
        entryId: "entry-active",
        restoredFromVersionId: "version-old",
        restoredFromRevision: 2,
        revision: Number.NaN,
        cursor: 4,
      }),
    });
    const service = await createService(store, { session });
    await expect(
      service.restoreEntryVersionForPath("Folder/active.md", await createEntryVersion()),
    ).rejects.toThrow("Restore confirmation does not match");
    expect(session.listEntryStates).toHaveBeenCalledOnce();
  });

  it("preserves the confirmation error if the recovery pull also fails", async ({ store }) => {
    const version = await createEntryVersion({ entryId: "entry-deleted" });
    const session = testSession({
      listEntryVersions: deletedHistory(version),
      restoreEntryVersions: async () => ({ cursor: 4, results: [] }),
    });
    const pullError = new Error("offline");
    const service = await createService(store, { session });
    vi.mocked(session.listEntryStates).mockRejectedValueOnce(pullError);
    await expect(
      service.restoreDeletedEntries([{ entryId: "entry-deleted", revision: 3 }]),
    ).rejects.toMatchObject({
      message: expect.stringContaining("Restore results do not match"),
      pullError,
    });
    expect(session.listEntryStates).toHaveBeenCalledOnce();
  });

  it("preserves the JS download error even when inspecting its status throws", async ({
    store,
  }) => {
    await store.upsertEntry(activeEntry);
    const error = Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
    Object.defineProperty(error, "status", {
      get() {
        throw new Error("unreadable status");
      },
    });
    const service = await createService(store, {
      blobClient: {
        downloadBlob: async () => {
          throw error;
        },
      },
    });
    await expect(
      service.previewEntryVersionForPath("Folder/active.md", await createEntryVersion()),
    ).rejects.toBe(error);
  });

  it("returns verified image bytes even when the extension differs", async ({ store }) => {
    await store.upsertEntry({ ...activeEntry, path: "Images/photo.png" });
    const bytes = new Uint8Array([0xff, 0xd8, 0xff]);
    const version = await createEntryVersion({ path: "Images/photo.png", bytes });
    const blobClient = await encryptedBlobs({ "blob-old": bytes });
    const open = vi.fn(async () => testSession());
    const service = await createService(store, { blobClient, open });
    await expect(service.previewEntryVersionForPath("Images/photo.png", version)).resolves.toEqual({
      status: "image",
      path: "Images/photo.png",
      reason: "before_delete",
      capturedAt: 200,
      mimeType: "image/jpeg",
      bytes,
    });
    expect(open).toHaveBeenCalledOnce();
  });

  it("rejects invalid UTF-16 before a path can resolve to a different file in WASM", async ({
    store,
  }) => {
    await store.upsertEntry({ ...activeEntry, path: "\ufffd.md" });
    const open = vi.fn();
    const service = await createService(store, { open });
    await expect(
      service.restoreEntryVersionForPath("\ud800.md", await createEntryVersion()),
    ).rejects.toThrow("Invalid Unicode in vault path");
    expect(open).not.toHaveBeenCalled();
  });

  it("passes a history cursor through WASM and downloads the selected version", async ({
    store,
  }) => {
    const body = "deleted body\n두 번째 줄";
    const path = "Folder/deleted.md";
    const version = await createEntryVersion({ entryId: "entry-deleted", path, body });
    const cursor = { capturedAt: deletedVersion.capturedAt, versionId: deletedVersion.versionId };
    const listEntryVersions = vi
      .fn()
      .mockResolvedValueOnce({
        entryId: "entry-deleted",
        versions: [deletedVersion],
        hasMore: true,
        nextBefore: cursor,
      })
      .mockResolvedValueOnce({
        entryId: "entry-deleted",
        versions: [version],
        hasMore: false,
        nextBefore: null,
      });
    const close = vi.fn();
    const session = testSession({ listEntryVersions, close });
    const open = vi.fn(async () => session);
    const blobs = await encryptedBlobs({ "blob-old": body });
    const service = await createService(store, {
      blobClient: {
        async downloadBlob(vault, id, check) {
          expect(close).toHaveBeenCalledOnce();
          expect(check).toBeTypeOf("function");
          check?.();
          return blobs.downloadBlob(vault, id);
        },
      },
      open,
    });

    await expect(service.previewDeletedEntry("entry-deleted", path)).resolves.toEqual({
      status: "text",
      path,
      text: body,
      reason: version.reason,
      capturedAt: version.capturedAt,
    });
    expect(open).toHaveBeenCalledOnce();
    expect(listEntryVersions).toHaveBeenNthCalledWith(1, expect.objectContaining({ before: null }));
    expect(listEntryVersions).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ before: cursor }),
    );
  });

  it("passes a listed version back through Wasm to the restore session", async ({ store }) => {
    await store.upsertEntry(activeEntry);
    const restoreEntryVersion = vi.fn(async () => ({
      entryId: "entry-active",
      restoredFromVersionId: "version-old",
      restoredFromRevision: 2,
      cursor: 4,
      revision: 4,
    }));
    const version = await createEntryVersion();
    const session = testSession({
      listEntryVersions: async ({ entryId }) => ({
        entryId,
        versions: [version],
        hasMore: false,
        nextBefore: null,
      }),
      restoreEntryVersion,
    });
    const service = await createService(store, { session });
    const page = await service.listEntryVersionsForPath("Folder/active.md", null, 25);
    expect(page).toMatchObject({ path: "Folder/active.md", dirty: false, versions: [version] });
    if (!page?.versions[0]) throw new Error("Missing listed version");
    await service.restoreEntryVersionForPath(page.path, page.versions[0]);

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
  it("rejects a pending history promise when stop closes the transport", async ({ store }) => {
    const started = createDeferred();
    const release = createDeferred();
    const close = vi.fn();
    const session = testSession({
      close,
      async listDeletedEntries() {
        started.resolve();
        await release.promise;
        return { entries: [], hasMore: false, nextBefore: null };
      },
    });
    const runtime = await createService(store, { session });
    const pending = runtime.listDeletedEntries(null, 25);
    await started.promise;
    runtime.stopAutoSync();
    expect(close).toHaveBeenCalledOnce();
    release.resolve();
    await expect(pending).rejects.toThrow("websocket closed");
    expect(close).toHaveBeenCalledOnce();
  });
});

async function createService(
  store: SyncStore,
  options: {
    session?: SyncRealtimeSession;
    blobClient?: Pick<SyncBlobClient, "downloadBlob">;
    open?: () => Promise<SyncRealtimeSession>;
  } = {},
) {
  const { syncRuntime } = createTestRuntime(new InMemoryVaultAdapter());
  await attachTestStore(syncRuntime, store);
  const session = options.session ?? testSession();
  session.listEntryStates = vi.fn(async () => ({
    targetCursor: 0,
    hasMore: false,
    nextAfter: null,
    entries: [],
  }));
  const open = vi
    .spyOn(SyncRealtimeClient.prototype, "openSession")
    .mockImplementation(options.open ?? (async () => session));
  const download =
    options.blobClient &&
    vi
      .spyOn(SyncBlobClient.prototype, "downloadBlob")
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
  path = "Folder/active.md",
  body = "old body",
  bytes = new TextEncoder().encode(body),
}: {
  entryId?: string;
  path?: string;
  body?: string;
  bytes?: Uint8Array;
} = {}) {
  return {
    versionId: "version-old",
    sourceRevision: 2,
    op: "upsert",
    blobId: "blob-old",
    encryptedMetadata: await encryptTestMetadata({
      entryId,
      revision: 2,
      op: "upsert",
      blobId: "blob-old",
      path,
      hash: await hashBytes(bytes),
    }),
    reason: "before_delete",
    capturedAt: 200,
  } as const;
}
