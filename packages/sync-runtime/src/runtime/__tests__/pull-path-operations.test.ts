import { describe, expect, vi } from "vitest";
import { createTestSyncStore } from "../../test-support/memory/in-memory-sync-store";
import { it } from "../../test-support/memory/store-test";
import { syncedEntry, testFile } from "../../test-support/fixtures/sync";
import { createSyncRuntime } from "../host";
import { testPlatform } from "../../test-support/platform";
import { pathRules } from "../../test-support/rules";
import { DEFAULT_SYNC_FILE_RULES } from "../../rules/policy";
import { DEFAULT_VAULT_CONFIG_SYNC_RULES } from "../../rules/policy";
import {
  collectConflicts,
  createBlobClient,
  createCommit,
  createEventGate,
  createPullService,
  createRealtimeSession,
  createVaultAdapter,
  encryptedBlobs,
  encryptRemoteMetadata,
  encryptTestBlob,
  hashText,
  type PullConflictSummary,
  pullResult,
  remoteCommit,
  remotePage,
  servePage,
  singlePageSession,
} from "../../test-support/scenarios/pull";
import { getLocalStateById, getRemoteStateById, listLocalStates, listRemoteStates } from "../../test-support/entries";

// Remote paths go through the production selection, which rejects non-portable names.
const defaultRules = pathRules({
  configDir: ".obsidian", fileRules: DEFAULT_SYNC_FILE_RULES, vaultConfigRules: DEFAULT_VAULT_CONFIG_SYNC_RULES,
});

describe("Pull path operations", () => {
  it.each([false, true])("preserves a blocked rename's local path (paginated: %s)", async (paginated) => {
    const store = createTestSyncStore();
    const adapter = createVaultAdapter({ "a.md": "content A", "b.md": "content B" });
    for (const id of ["a", "b"]) {
      await store.upsertEntry(
        syncedEntry({
          entryId: id,
          path: `${id}.md`,
          blobId: `blob-${id}`,
          hash: await hashText(`content ${id.toUpperCase()}`),
        }),
      );
    }
    const commits = [];
    for (const [id, path, cursor] of [
      ["a", "bad:name.md", 2],
      ["b", "a.md", 3],
    ] as const) {
      commits.push(
        await remoteCommit({
          cursor,
          entryId: id,
          revision: 2,
          baseRevision: 1,
          blobId: `blob-${id}`,
          path,
          text: `content ${id.toUpperCase()}`,
        }),
      );
    }
    const conflicts: PullConflictSummary[] = [];
    const blobClient = await encryptedBlobs({ "blob-b": "content B" });
    const download = vi.spyOn(blobClient, "downloadBlob");
    const service = createPullService(store, adapter, {
      shouldApplyRemotePath: defaultRules.acceptRemote,
      blobClient,
      applyWindowSize: paginated ? 1 : undefined,
      onConflict: (event) => conflicts.push(event),
    });
    const pages = paginated
      ? commits.map((commit, index) => ({ cursor: commit.cursor, hasMore: index === 0, commits: [commit] }))
      : [{ cursor: 3, hasMore: false, commits }];
    await service.pullOnce(createRealtimeSession({ pages }));

    // The ignored rename and the accepted write share a local path owner;
    // applying the ignored state must not make the write download again.
    expect(download).toHaveBeenCalledTimes(1);
    expect(adapter.text("a.md")).toBe("content A");
    expect(adapter.files.has("bad:name.md")).toBe(false);
    expect(conflicts).toHaveLength(1);
    expect(adapter.text(conflicts[0]!.conflictPath!)).toBe("content B");
    expect(await getLocalStateById(store, "a")).toMatchObject({ path: "a.md" });
    expect(await getRemoteStateById(store, "a")).toMatchObject({ path: "bad:name.md", revision: 2 });
    expect(await store.getCursor()).toBe(3);
    await store.close();
  });

  it.for(["rename", "delete"] as const)(
    "reports a skipped remote file and clears its warning after a remote %s",
    async (operation, { store, onTestFinished }) => {
      const runtime = createSyncRuntime(testPlatform());
      runtime.setStore(store);
      onTestFinished(() => runtime.dispose());
      const adapter = createVaultAdapter({});
      const path = "bad:name.md";
      const hash = await hashText("remote content");
      const onRemoteStatesChange = vi.fn();
      const service = createPullService(store, adapter, {
        shouldApplyRemotePath: defaultRules.acceptRemote,
        blobClient: await encryptedBlobs({ "blob-remote": "remote content" }),
        onRemoteStatesChange,
      });
      await service.pullOnce(await remotePage(1, [{ entryId: "remote", blobId: "blob-remote", path, hash }]));

      expect(adapter.files.size).toBe(0);
      expect(await store.listDirtyEntries()).toEqual([]);
      await expect(runtime.listBlockedSyncFiles()).resolves.toEqual([
        { path, reason: "incompatible_path", encryptedSizeBytes: null, maxFileSizeBytes: null },
      ]);
      expect(onRemoteStatesChange).toHaveBeenCalledTimes(1);

      const deleted = operation === "delete";
      await service.pullOnce(
        singlePageSession(2, [createCommit({
          cursor: 2,
          entryId: "remote",
          revision: 2,
          baseRevision: 1,
          op: deleted ? "delete" : "upsert",
          blobId: deleted ? null : "blob-remote",
          encryptedMetadata: await encryptRemoteMetadata({
            entryId: "remote",
            revision: 2,
            deleted,
            blobId: deleted ? null : "blob-remote",
            path: deleted ? path : "safe.md",
            hash,
          }),
        })]),
      );
      await expect(runtime.listBlockedSyncFiles()).resolves.toEqual([]);
      expect(onRemoteStatesChange).toHaveBeenCalledTimes(2);
      if (!deleted) expect(adapter.text("safe.md")).toBe("remote content");

      await service.pullOnce(singlePageSession(2, []));
      expect(onRemoteStatesChange).toHaveBeenCalledTimes(2);
    },
  );

  it("skips remote vault config writes when the current rules reject the path", async ({ store }) => {
    const adapter = createVaultAdapter({ ".obsidian/app.json": '{"theme":"local"}' });
    const configHash = await hashText('{"theme":"remote"}');

    const session = await remotePage(2, [{ ...testFile("config", ".obsidian/app.json"), hash: configHash }]);

    const service = createPullService(store, adapter, {
      shouldApplyRemotePath: (path) => path !== ".obsidian/app.json",
    });

    await expect(service.pullOnce(session)).resolves.toEqual(pullResult({ cursor: 2 }));
    expect(adapter.text(".obsidian/app.json")).toBe('{"theme":"local"}');
    expect(adapter.writes).toEqual([]);
    expect(await getRemoteStateById(store, "entry-config")).toMatchObject({
      entryId: "entry-config",
      path: ".obsidian/app.json",
      revision: 1,
      blobId: "blob-config",
      hash: configHash,
      deleted: false,
    });
    expect(await getLocalStateById(store, "entry-config")).toBeNull();
  });

  it("skips multiple config entries sharing a path without exhausting retries", async ({ store }) => {
    const path = ".obsidian/app.json";
    const adapter = createVaultAdapter({ [path]: "local config" });
    const hash = await hashText("remote config");
    const commits = await Promise.all(
      Array.from({ length: 4 }, async (_, index) => {
        const entryId = `config-${index}`;
        const blobId = `blob-${index}`;
        return await remoteCommit({ cursor: index + 1, entryId, blobId, path, hash });
      }),
    );
    const service = createPullService(store, adapter, {
      shouldApplyRemotePath: () => false,
      onProgress: undefined,
    });

    await expect(service.pullOnce(singlePageSession(4, commits))).resolves.toEqual(pullResult({ cursor: 4 }));
    expect(await store.getCursor()).toBe(4);
    expect(await listRemoteStates(store)).toHaveLength(4);
    expect(await listLocalStates(store)).toEqual([]);
    expect(adapter.text(path)).toBe("local config");
    expect(adapter.writes).toEqual([]);
  });

  it.each([false, true])(
    "preserves a directory at a tombstone's historical path (already known: %s)",
    async (alreadyKnown) => {
      const store = createTestSyncStore();
      const adapter = createVaultAdapter({ "folder/note.md": "local note" });
      await adapter.mkdir("folder");
      if (alreadyKnown) {
        await store.upsertEntry({
          entryId: "old-file", path: "folder", revision: 2, blobId: null,
          hash: null, deleted: true, updatedAt: 1,
        });
      }
      const commit = await remoteCommit({
        cursor: 2,
        entryId: "old-file",
        revision: 2,
        op: "delete",
        path: "folder",
      });
      const service = createPullService(store, adapter, { onProgress: undefined });

      await expect(service.pullOnce(singlePageSession(2, [commit]))).resolves.toMatchObject({
        cursor: 2,
        filesWritten: 0,
        filesDeleted: 0,
      });
      expect(await store.getCursor()).toBe(2);
      expect(await getRemoteStateById(store, "old-file")).toMatchObject({ revision: 2, deleted: true });
      expect(await adapter.exists("folder")).toBe(true);
      expect(adapter.text("folder/note.md")).toBe("local note");
      expect(adapter.removes).toEqual([]);
      await store.close();
    },
  );

  it("applies a tombstone when live writes for the path are rejected", async ({ store }) => {
    const path = "Notes/a:b.md";
    const adapter = createVaultAdapter({ [path]: "legacy content" });
    await store.upsertEntry(
      syncedEntry({
        entryId: "entry-incompatible",
        path,
        blobId: "blob-legacy",
        hash: await hashText("legacy content"),
      }),
    );

    const session = await remotePage(2, [
      { entryId: "entry-incompatible", op: "delete", revision: 2, baseRevision: 1, path },
    ]);
    const service = createPullService(store, adapter, { shouldApplyRemotePath: (_path, deleted) => deleted });

    await expect(service.pullOnce(session)).resolves.toMatchObject({
      cursor: 2,
      entriesApplied: 1,
      filesDeleted: 1,
    });
    expect(adapter.files.has(path)).toBe(false);
    expect(await getRemoteStateById(store, "entry-incompatible")).toMatchObject({
      revision: 2, deleted: true,
    });
  });

  it("applies remote path changes using a vault rename", async ({ store }) => {
    const adapter = createVaultAdapter({ "Old/path.md": "old content" });
    const suppressionCalls: string[][] = [];
    await store.upsertEntry(
      syncedEntry({
        entryId: "entry-rename",
        path: "Old/path.md",
        blobId: "blob-old",
        hash: await hashText("old content"),
      }),
    );

    const { session, blobClient } = await servePage(2, [
      {
        entryId: "entry-rename",
        revision: 2,
        blobId: "blob-new",
        path: "New/path.md",
        body: "renamed content",
      },
    ]);

    const service = createPullService(store, adapter, {
      eventGate: createEventGate(suppressionCalls),
      blobClient,
    });

    const result = await service.pullOnce(session);

    expect(result).toEqual(pullResult({ cursor: 2, entriesApplied: 1, filesWritten: 1 }));
    expect(adapter.renames).toEqual([{ oldPath: "Old/path.md", newPath: "New/path.md" }]);
    expect(adapter.removes).toEqual([]);
    expect(adapter.text("Old/path.md")).toBeNull();
    expect(adapter.text("New/path.md")).toBe("renamed content");
    expect(await store.getEntryById("entry-rename")).toEqual({
      entryId: "entry-rename",
      path: "New/path.md",
      revision: 2,
      blobId: "blob-new",
      hash: await hashText("renamed content"),
      deleted: false,
      updatedAt: 2,
      localMtime: null,
      localSize: null,
    });
    expect(suppressionCalls).toEqual([["Old/path.md", "New/path.md"]]);
  });

  it("handles renames and deletes using the stored entry mapping", async ({ store }) => {
    const adapter = createVaultAdapter({ "Old/path.md": "old content" });
    const suppressionCalls: string[][] = [];
    await store.upsertEntry(
      syncedEntry({
        entryId: "entry-1",
        path: "Old/path.md",
        blobId: "blob-old",
        hash: await hashText("old content"),
      }),
    );

    const session = await remotePage(3, [
      {
        cursor: 2,
        entryId: "entry-1",
        revision: 2,
        blobId: "blob-rename",
        path: "New/path.md",
        text: "renamed content",
      },
      { entryId: "entry-1", op: "delete", revision: 3, baseRevision: 2, path: "New/path.md" },
    ]);
    const client = await encryptedBlobs({ "blob-rename": "renamed content" });

    const service = createPullService(store, adapter, {
      eventGate: createEventGate(suppressionCalls),
      blobClient: client,
    });

    const result = await service.pullOnce(session);

    expect(result).toEqual(pullResult({ cursor: 3, entriesApplied: 1, filesDeleted: 1 }));
    expect(adapter.files.size).toBe(0);
    expect(await store.getCursor()).toBe(3);
    expect(await store.getEntryById("entry-1")).toEqual({
      entryId: "entry-1",
      path: "New/path.md",
      revision: 3,
      blobId: null,
      hash: null,
      deleted: true,
      updatedAt: 3,
      localMtime: null,
      localSize: null,
    });
    expect(suppressionCalls).toEqual([["Old/path.md"]]);
  });

  it("applies path swaps as one dependency batch", async ({ store }) => {
    const adapter = createVaultAdapter({ "Folder/a.md": "old a", "Folder/b.md": "old b" });
    const suppressionCalls: string[][] = [];
    await store.upsertEntry(
      syncedEntry({ ...testFile("a"), blobId: "blob-a-old", hash: await hashText("old a") }),
    );
    await store.upsertEntry(
      syncedEntry({ ...testFile("b"), blobId: "blob-b-old", hash: await hashText("old b") }),
    );

    const { session, blobClient } = await servePage(3, [
      {
        cursor: 2,
        entryId: "entry-a",
        revision: 2,
        blobId: "blob-a-new",
        path: "Folder/b.md",
        body: "new a",
      },
      { entryId: "entry-b", revision: 2, blobId: "blob-b-new", path: "Folder/a.md", body: "new b" },
    ]);

    const service = createPullService(store, adapter, {
      eventGate: createEventGate(suppressionCalls),
      blobClient,
    });

    await expect(service.pullOnce(session)).resolves.toEqual(
      pullResult({ cursor: 3, entriesApplied: 2, filesWritten: 2, filesDeleted: 2 }),
    );
    expect(adapter.text("Folder/a.md")).toBe("new b");
    expect(adapter.text("Folder/b.md")).toBe("new a");
    expect((await store.getEntryById("entry-a"))?.path).toBe("Folder/b.md");
    expect((await store.getEntryById("entry-b"))?.path).toBe("Folder/a.md");
    expect(suppressionCalls).toEqual([["Folder/a.md", "Folder/b.md"]]);
  });

  it("applies path swaps split across pull pages as one manifest", async ({ store }) => {
    const adapter = createVaultAdapter({ "Folder/a.md": "old a", "Folder/b.md": "old b" });
    await store.upsertEntry(
      syncedEntry({ ...testFile("a"), blobId: "blob-a-old", hash: await hashText("old a") }),
    );
    await store.upsertEntry(
      syncedEntry({ ...testFile("b"), blobId: "blob-b-old", hash: await hashText("old b") }),
    );

    const fillerCommits = await Promise.all(
      Array.from({ length: 49 }, async (_, index) => {
        const id = index + 1;
        const body = `filler ${id}`;
        return await remoteCommit({
          cursor: id + 1,
          entryId: `entry-filler-${id}`,
          blobId: `blob-filler-${id}`,
          path: `Folder/filler-${id}.md`,
          text: body,
        });
      }),
    );
    const session = createRealtimeSession({
      pages: [
        {
          cursor: 50,
          hasMore: true,
          commits: [
            await remoteCommit({
              cursor: 1,
              entryId: "entry-a",
              revision: 2,
              blobId: "blob-a-new",
              path: "Folder/b.md",
              text: "new a",
            }),
            ...fillerCommits,
          ],
        },
        {
          cursor: 51,
          hasMore: false,
          commits: [
            await remoteCommit({
              cursor: 51,
              entryId: "entry-b",
              revision: 2,
              blobId: "blob-b-new",
              path: "Folder/a.md",
              text: "new b",
            }),
          ],
        },
      ],
    });
    const client = createBlobClient({
      blobs: {
        "blob-a-new": await encryptTestBlob("blob-a-new", new TextEncoder().encode("new a")),
        "blob-b-new": await encryptTestBlob("blob-b-new", new TextEncoder().encode("new b")),
        ...Object.fromEntries(
          await Promise.all(
            Array.from({ length: 49 }, async (_, index) => {
              const id = index + 1;
              return [
                `blob-filler-${id}`,
                await encryptTestBlob(`blob-filler-${id}`, new TextEncoder().encode(`filler ${id}`)),
              ] as const;
            }),
          ),
        ),
      },
    });
    const conflicts: PullConflictSummary[] = [];

    const service = createPullService(store, adapter, {
      blobClient: client,
      onConflict: collectConflicts(conflicts),
    });

    await expect(service.pullOnce(session)).resolves.toMatchObject({
      cursor: 51,
      entriesApplied: 51,
      filesWritten: 51,
      filesDeleted: 2,
      conflictsCreated: 0,
    });
    expect(adapter.text("Folder/a.md")).toBe("new b");
    expect(adapter.text("Folder/b.md")).toBe("new a");
    expect(conflicts).toEqual([]);
  });
});
