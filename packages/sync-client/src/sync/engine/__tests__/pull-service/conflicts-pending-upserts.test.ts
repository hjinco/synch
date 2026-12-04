import { describe, expect } from "vitest";
import { createTestSyncStore } from "../../../../test-support/memory/in-memory-sync-store";
import { it } from "../../../../test-support/memory/store-test";
import { queueMutation, syncedEntry, testFile } from "../../../../test-support/fixtures/sync";
import {
  collectConflicts,
  conflictTimestamp,
  createPullService,
  createVaultAdapter,
  hashText,
  pullResult,
  servePage,
  type PullConflictSummary,
} from "../../../../test-support/scenarios/pull";

describe("SyncPullService pending upsert conflict resolution", () => {
  it("lets the latest remote vault config replace a pending local version without a conflict copy", async ({
    store,
  }) => {
    const path = ".obsidian/graph.json";
    const adapter = {
      ...createVaultAdapter({ [path]: '{"local":true}' }),
      isProtectedVaultPath: (candidate: string) => candidate.includes(".sync-conflict-"),
    };
    const localHash = await hashText('{"local":true}');
    const remoteHash = await hashText('{"remote":true}');
    await store.upsertEntry(
      syncedEntry({ entryId: "entry-graph", path, revision: 2, blobId: "blob-current", hash: localHash }),
    );
    await queueMutation(store, {
      mutationId: "mutation-graph",
      entryId: "entry-graph",
      baseRevision: 2,
      blobId: "blob-local",
      hash: localHash,
      createdAt: 2,
      path,
    });

    const conflicts: PullConflictSummary[] = [];
    const { session, blobClient } = await servePage(3, [
      {
        entryId: "entry-graph",
        revision: 3,
        blobId: "blob-remote",
        path,
        hash: remoteHash,
        body: '{"remote":true}',
      },
    ]);
    const service = createPullService(store, adapter, {
      shouldUseLatestRemoteVersion: (candidate) => candidate.startsWith(".obsidian/"),
      blobClient,
      onConflict: (event) => conflicts.push(event),
      now: conflictTimestamp,
    });

    await expect(service.pullOnce(session)).resolves.toEqual(
      pullResult({ cursor: 3, entriesApplied: 1, filesWritten: 1 }),
    );
    expect(adapter.text(path)).toBe('{"remote":true}');
    expect(adapter.text(".obsidian/graph.sync-conflict-20260422-101112.json")).toBeNull();
    expect(await store.listDirtyEntries()).toEqual([]);
    expect(conflicts).toEqual([]);
  });

  it("clears a same-entry pending upsert when the pulled remote state has identical content", async ({
    store,
  }) => {
    const body = "same body";
    const hash = await hashText(body);
    const adapter = createVaultAdapter({ "Folder/note.md": body });
    await store.upsertEntry(syncedEntry({ ...testFile("note"), revision: 2, blobId: "blob-current", hash }));
    await queueMutation(store, {
      ...testFile("note"),
      mutationId: "mutation-note",
      baseRevision: 2,
      blobId: "blob-local-pending",
      hash,
      createdAt: 2,
    });

    const conflicts: Array<{ originalPath: string; conflictPath: string | null }> = [];
    const { session, blobClient } = await servePage(3, [
      { ...testFile("note"), revision: 3, blobId: "blob-remote", hash, body },
    ]);

    const service = createPullService(store, adapter, {
      blobClient,
      onConflict(event) {
        conflicts.push({ originalPath: event.originalPath, conflictPath: event.conflictPath });
      },
      now: conflictTimestamp,
    });

    await expect(service.pullOnce(session)).resolves.toEqual(pullResult({ cursor: 3, entriesApplied: 1 }));
    expect(adapter.text("Folder/note.md")).toBe(body);
    expect(adapter.writes).toEqual([]);
    expect(adapter.text("Folder/note.sync-conflict-20260422-101112.md")).toBeNull();
    expect(conflicts).toEqual([]);
    expect(await store.listDirtyEntries()).toEqual([]);
    expect(await store.getEntryById("entry-note")).toMatchObject({
      revision: 3,
      blobId: "blob-remote",
      hash,
    });
  });

  it("preserves current vault content when a matching pending upsert is stale", async ({ store }) => {
    const queuedBody = "same body";
    const currentBody = "changed after queue";
    const hash = await hashText(queuedBody);
    const adapter = createVaultAdapter({ "Folder/note.md": currentBody });
    await store.upsertEntry(syncedEntry({ ...testFile("note"), revision: 2, blobId: "blob-current", hash }));
    await queueMutation(store, {
      ...testFile("note"),
      mutationId: "mutation-note",
      baseRevision: 2,
      blobId: "blob-local-pending",
      hash,
      createdAt: 2,
    });

    const conflicts: PullConflictSummary[] = [];
    const { session, blobClient } = await servePage(3, [
      { ...testFile("note"), revision: 3, blobId: "blob-remote", hash, body: queuedBody },
    ]);

    const service = createPullService(store, adapter, {
      blobClient,
      onConflict: collectConflicts(conflicts),
      now: conflictTimestamp,
    });

    await expect(service.pullOnce(session)).resolves.toEqual(
      pullResult({ cursor: 3, entriesApplied: 1, filesWritten: 1, conflictsCreated: 1 }),
    );
    expect(adapter.text("Folder/note.md")).toBe(queuedBody);
    expect(adapter.text("Folder/note.sync-conflict-20260422-101112.md")).toBe(currentBody);
    expect(await store.listDirtyEntries()).toEqual([]);
    expect(conflicts).toEqual([
      {
        entryId: "entry-note",
        reason: "local_pending_mutation",
        originalPath: "Folder/note.md",
        conflictPath: "Folder/note.sync-conflict-20260422-101112.md",
      },
    ]);
  });

  it.each([undefined, "prefer-remote"] as const)(
    "resolves pending upserts without a cached base using policy %s",
    async (policy) => {
      const store = createTestSyncStore();
      const adapter = createVaultAdapter({ "Folder/note.md": "local body" });
      await store.upsertEntry(
        syncedEntry({ ...testFile("note"), revision: 2, blobId: "blob-current", hash: "local-hash" }),
      );
      await queueMutation(store, {
        ...testFile("note"),
        mutationId: "mutation-note",
        baseRevision: 2,
        blobId: "blob-local-pending",
        hash: "local-hash",
        createdAt: 2,
      });

      const conflicts: Array<{ originalPath: string; conflictPath: string | null }> = [];
      const { session, blobClient } = await servePage(3, [
        { ...testFile("note"), revision: 3, blobId: "blob-remote", body: "remote body" },
      ]);

      const service = createPullService(store, adapter, {
        getConflictPolicy: policy === undefined ? undefined : () => policy,
        blobClient,
        onConflict(event) {
          conflicts.push({ originalPath: event.originalPath, conflictPath: event.conflictPath });
        },
        now: conflictTimestamp,
      });

      await expect(service.pullOnce(session)).resolves.toEqual(
        pullResult({
          cursor: 3,
          entriesApplied: 1,
          filesWritten: 1,
          conflictsCreated: policy === "prefer-remote" ? 0 : 1,
        }),
      );
      expect(adapter.text("Folder/note.md")).toBe("remote body");
      expect(adapter.text("Folder/note.sync-conflict-20260422-101112.md")).toBe(
        policy === "prefer-remote" ? null : "local body",
      );
      expect(conflicts).toEqual([
        {
          originalPath: "Folder/note.md",
          conflictPath: policy === "prefer-remote" ? null : "Folder/note.sync-conflict-20260422-101112.md",
        },
      ]);
      expect(await store.listDirtyEntries()).toEqual([]);
      expect((await store.getEntryById("entry-note"))?.revision).toBe(3);

      await store.close();
    },
  );
});
