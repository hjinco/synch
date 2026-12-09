import { describe, expect } from "vitest";
import { syncPage } from "./sync-session";
import { it } from "../../test-support/memory/store-test";
import { queueMutation, syncedEntry, testFile } from "../../test-support/fixtures/sync";
import { createVaultAdapter, hashText } from "../../test-support/scenarios/pull";

describe("Pull pending upsert conflict resolution", () => {
  it("lets the latest remote vault config replace a pending local version without a conflict copy", async ({
    store,
  }) => {
    const path = ".obsidian/graph.json";
    const adapter = {
      ...createVaultAdapter({ [path]: '{"local":true}' }),
      isProtectedVaultPath: (candidate: string) => candidate.includes(".sync-conflict-"),
    };
    const localHash = await hashText('{"local":true}');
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

    const { errors, conflict } = await syncPage(store, adapter, 3, [
      { entryId: "entry-graph", revision: 3, blobId: "blob-remote", path, text: '{"remote":true}' },
    ]);
    expect(errors).toEqual([]);
    expect(await store.getCursor()).toBe(3);
    expect(adapter.text(path)).toBe('{"remote":true}');
    expect(adapter.conflictPaths()).toEqual([]);
    expect(await store.listDirtyEntries()).toEqual([]);
    expect(conflict).not.toHaveBeenCalled();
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

    const { errors, conflict } = await syncPage(store, adapter, 3, [
      { ...testFile("note"), revision: 3, blobId: "blob-remote", text: body },
    ]);
    expect(errors).toEqual([]);
    expect(await store.getCursor()).toBe(3);
    expect(adapter.text("Folder/note.md")).toBe(body);
    expect(adapter.writes).toEqual([]);
    expect(adapter.conflictPaths()).toEqual([]);
    expect(conflict).not.toHaveBeenCalled();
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

    const { errors, conflict } = await syncPage(store, adapter, 3, [
      { ...testFile("note"), revision: 3, blobId: "blob-remote", text: queuedBody },
    ]);
    expect(errors).toEqual([]);
    expect(await store.getCursor()).toBe(3);
    expect(adapter.text("Folder/note.md")).toBe(queuedBody);
    expect(adapter.conflictPaths()).toHaveLength(1);
    const conflictPath = adapter.conflictPaths()[0]!;
    expect(adapter.text(conflictPath)).toBe(currentBody);
    expect(await store.listDirtyEntries()).toEqual([]);
    expect(conflict).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        entryId: "entry-note",
        reason: "local_pending_mutation",
        originalPath: "Folder/note.md",
        conflictPath,
      }),
    );
  });

  it.for([undefined, "prefer-remote"] as const)(
    "resolves pending upserts without a cached base using policy %s",
    async (policy, { store }) => {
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

      const { errors, conflict } = await syncPage(
        store,
        adapter,
        3,
        [{ ...testFile("note"), revision: 3, blobId: "blob-remote", text: "remote body" }],
        { policy },
      );
      expect(errors).toEqual([]);
      expect(await store.getCursor()).toBe(3);
      expect(adapter.text("Folder/note.md")).toBe("remote body");
      const paths = adapter.conflictPaths();
      expect(paths).toHaveLength(policy === "prefer-remote" ? 0 : 1);
      if (paths.length) expect(adapter.text(paths[0]!)).toBe("local body");
      expect(conflict).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          originalPath: "Folder/note.md",
          conflictPath: paths[0] ?? null,
        }),
      );
      expect(await store.listDirtyEntries()).toEqual([]);
      expect((await store.getEntryById("entry-note"))?.revision).toBe(3);
    },
  );
});
