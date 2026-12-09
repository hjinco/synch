import { describe, expect } from "vitest";
import { createTestSyncStore } from "../../test-support/memory/in-memory-sync-store";
import { it } from "../../test-support/memory/store-test";
import { queueMutation, syncedEntry, testFile } from "../../test-support/fixtures/sync";
import { decryptSyncBlob } from "../../test-support/crypto";
import {
  collectConflicts,
  conflictTimestamp,
  createBlobClient,
  createEventGate,
  createPullService,
  createVaultAdapter,
  hashText,
  remotePage,
  servePage,
  TEST_VAULT_KEY,
  type PullConflictSummary,
} from "../../test-support/scenarios/pull";
import { SyncStateChangedError } from "../../errors";

const sharedPath = "Folder/shared.md";
const conflictPath = "Folder/shared.sync-conflict-20260422-101112.md";

describe("Pull path conflicts", () => {
  it("ignores remote conflict copies and preserves the local copy in the same window", async ({ store }) => {
    const adapter = createVaultAdapter();
    const { session, blobClient } = await servePage(3, [
      { ...testFile("d", conflictPath), cursor: 1, body: "named like a copy" },
      { ...testFile("a", sharedPath), cursor: 2, body: "first" },
      { ...testFile("b", sharedPath), cursor: 3, body: "second" },
    ]);
    await createPullService(store, adapter, { blobClient, now: conflictTimestamp }).pullOnce(session);
    expect(adapter.text(sharedPath)).toBe("first");
    expect(adapter.text(conflictPath)).toBe("second");
    expect(adapter.text(conflictPath.replace(".md", "-2.md"))).toBeNull();
  });

  it("names the same conflict copy when a window is planned again", async ({ store }) => {
    const adapter = createVaultAdapter();
    const { session, blobClient } = await servePage(2, [
      { ...testFile("a", sharedPath), cursor: 1, body: "first" },
      { ...testFile("b", sharedPath), cursor: 2, body: "second" },
    ]);
    const download = blobClient.downloadBlob.bind(blobClient);
    let interrupted = false;
    blobClient.downloadBlob = async (...args) => {
      if (!interrupted) {
        interrupted = true;
        throw new SyncStateChangedError();
      }
      return await download(...args);
    };
    await createPullService(store, adapter, { blobClient, now: conflictTimestamp }).pullOnce(session);
    expect(interrupted).toBe(true);
    expect(adapter.text(sharedPath)).toBe("first");
    expect(adapter.text(conflictPath)).toBe("second");
  });

  it("adopts an unpushed local entry when the same remote path has identical content", async ({ store }) => {
    const body = "same body";
    const hash = await hashText(body);
    const adapter = createVaultAdapter({ [sharedPath]: body });
    const file = testFile("local", sharedPath);
    await store.upsertEntry(
      syncedEntry({ ...file, revision: 0, hash, localMtime: 123, localSize: body.length }),
    );
    await queueMutation(store, { ...file, hash, mutationId: "mutation-local", createdAt: 2 });

    const conflicts: PullConflictSummary[] = [];
    const session = await remotePage(2, [{ ...testFile("remote", sharedPath), hash }]);
    const client = createBlobClient({});

    const service = createPullService(store, adapter, {
      blobClient: client,
      onConflict: collectConflicts(conflicts),
      now: conflictTimestamp,
    });

    await service.pullOnce(session);
    expect(await store.getCursor()).toBe(2);
    expect(adapter.text(sharedPath)).toBe(body);
    expect(adapter.text(conflictPath)).toBeNull();
    expect(await store.getEntryById("entry-local")).toBeNull();
    expect(await store.getEntryById("entry-remote")).toMatchObject({
      entryId: "entry-remote",
      path: sharedPath,
      revision: 1,
      hash,
      localMtime: 123,
      localSize: body.length,
    });
    const cachedRemote = await store.getBlob("blob-remote");
    expect(cachedRemote).toMatchObject({ blobId: "blob-remote", hash });
    expect(
      await decryptSyncBlob(TEST_VAULT_KEY, cachedRemote!.encryptedBytes, { blobId: "blob-remote" }),
    ).toEqual(new TextEncoder().encode(body));
    expect(await store.listDirtyEntries()).toEqual([]);
    expect(conflicts).toEqual([]);
  });

  it.each([["note", "Folder/note.md"], ["image", "Folder/image.png"]])(
    "rejects downloaded %s content that does not match its authenticated metadata hash",
    async (_kind, path) => {
      const store = createTestSyncStore();
      const adapter = createVaultAdapter();
      const { session, blobClient } = await servePage(2, [
        { ...testFile("remote", path), hash: await hashText("expected body"), body: "served body" },
      ]);
      const service = createPullService(store, adapter, { blobClient });
      await expect(service.pullOnce(session)).rejects.toThrow("Entry state entry-remote@1 hash does not match metadata.");
      expect(adapter.text(path)).toBeNull();
      expect(await store.getEntryById("entry-remote")).toBeNull();
      expect(await store.getCursor()).toBe(0);
    },
  );

  it("materializes same-path remote entries as conflict copies", async ({ store }) => {
    const adapter = createVaultAdapter();
    const suppressionCalls: string[][] = [];
    const conflicts: PullConflictSummary[] = [];
    const { session, blobClient } = await servePage(2, [
      { ...testFile("a", sharedPath), cursor: 1, body: "first body" },
      { ...testFile("b", sharedPath), body: "second body" },
    ]);

    const service = createPullService(store, adapter, {
      eventGate: createEventGate(suppressionCalls),
      blobClient,
      onConflict: collectConflicts(conflicts),
      now: conflictTimestamp,
    });

    await service.pullOnce(session);
    expect(adapter.text(sharedPath)).toBe("first body");
    expect(adapter.text(conflictPath)).toBe("second body");
    expect((await store.getEntryById("entry-a"))?.path).toBe(sharedPath);
    expect((await store.getEntryById("entry-b"))?.path).toBe(conflictPath);
    expect(await store.getCursor()).toBe(2);
    expect(conflicts).toEqual([
      {
        entryId: "entry-b",
        reason: "remote_path_collision",
        originalPath: sharedPath,
        conflictPath: conflictPath,
      },
    ]);
    expect(suppressionCalls).toEqual([[sharedPath, conflictPath]]);
  });
});
