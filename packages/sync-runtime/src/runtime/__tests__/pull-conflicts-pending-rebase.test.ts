import { describe, expect, it, vi } from "vitest";
import { createTestContentRuntime } from "../../test-support/fixtures/content-runtime";
import { createTestSyncStore } from "../../test-support/memory/in-memory-sync-store";
import { testFile } from "../../test-support/fixtures/sync";
import { hashBytes } from "../../content/content";
import {
  collectConflicts,
  conflictTimestamp,
  createBlobClient,
  createPullService,
  createVaultAdapter,
  encryptTestBlob,
  hashText,
  pullResult,
  remoteCommit,
  seedPendingEdit,
  servePage,
  singlePageSession,
  type PullConflictSummary,
} from "../../test-support/scenarios/pull";
import { getLocalStateById, getRemoteStateById } from "../../test-support/entries";

describe("Pull pending upsert rebase conflict resolution", () => {
  const independentEdits = {
    baseBody: "Title\n\noriginal line\n",
    localBody: "Title\n\nlocal line\n",
    remoteBody: "Remote title\n\noriginal line\n",
    mergedBody: "Remote title\n\nlocal line\n",
  };
  it.each(["identical", "included by remote"] as const)(
    "preserves a later save when the pending edit is %s",
    async (initial) => {
      const path = "note.md";
      const baseBody = "one\ntwo\nthree\nfour\nfive\n";
      const remoteBody = "ONE\ntwo\nTHREE\nfour\nfive\n";
      const localBody = initial === "identical" ? remoteBody : "ONE\ntwo\nthree\nfour\nfive\n";
      const laterBody = localBody.replace("five", "FIVE");
      const finalBody = remoteBody.replace("five", "FIVE");
      const remoteHash = await hashText(remoteBody);
      const store = createTestSyncStore();
      const vault = createVaultAdapter({ [path]: localBody });
      const encode = (body: string) => new TextEncoder().encode(body);
      await seedPendingEdit(store, baseBody, await hashText(localBody), {
        entryId: "note",
        path,
        baseBlobId: "base",
        localBlobId: "local",
      });
      const commit = await remoteCommit({
        cursor: 3,
        entryId: "note",
        revision: 3,
        blobId: "remote",
        path,
        hash: remoteHash,
      });
      let saved = false;
      const service = createPullService(store, vault, {
        blobClient: createBlobClient({
          blobs: { remote: await encryptTestBlob("remote", encode(remoteBody)) },
        }),
        onFileSyncStarted() {
          if (!saved) {
            saved = true;
            vault.files.set(path, encode(laterBody));
          }
        },
      });
      const session = singlePageSession(3, [commit]);
      await expect(service.pullOnce(session)).resolves.toMatchObject({ cursor: 3, conflictsCreated: 0 });
      expect(vault.text(path)).toBe(finalBody);
      expect(await store.getDirtyEntryMutation("note")).toMatchObject({
        baseRevision: 3, baseHash: remoteHash, hash: await hashText(finalBody),
      });
      await store.close();
    },
  );

  it.each([
    { name: "independent lines", policy: undefined, ...independentEdits },
    { name: "independent lines", policy: "prefer-remote", ...independentEdits },
    {
      name: "first-line insertion in a note with a BOM", policy: "prefer-remote",
      baseBody: "\uFEFFone\ntwo\n", localBody: "\uFEFFintro\none\ntwo\n",
      remoteBody: "\uFEFFONE\ntwo\n", mergedBody: "\uFEFFintro\nONE\ntwo\n",
    },
    {
      name: "note containing Unicode line and paragraph separators", policy: "prefer-remote",
      baseBody: "\uFEFFkeep\u2028also keep\u2029a\nb\nc\n", localBody: "\uFEFFkeep\u2028also keep\u2029A\nb\nc\n",
      remoteBody: "\uFEFFkeep\u2028also keep\u2029a\nb\nC\n", mergedBody: "\uFEFFkeep\u2028also keep\u2029A\nb\nC\n",
    },
  ] as const)(
    "rebases $name before applying conflict policy $policy",
    async ({ policy, baseBody, localBody, remoteBody, mergedBody }) => {
      const store = createTestSyncStore();
      const localHash = await hashText(localBody);
      const remoteHash = await hashText(remoteBody);
      const mergedHash = await hashText(mergedBody);
      const adapter = createVaultAdapter({ "Folder/note.md": localBody });
      await seedPendingEdit(store, baseBody, localHash);

      const conflicts: PullConflictSummary[] = [];
      const { session, blobClient } = await servePage(3, [
        { ...testFile("note"), revision: 3, blobId: "blob-remote", hash: remoteHash, body: remoteBody },
      ]);

      const getConflictPolicy = policy === undefined ? undefined : vi.fn(() => policy);
      const service = createPullService(store, adapter, {
        contentRuntime: createTestContentRuntime({ maxBytesInFlight: 1 }),
        getConflictPolicy,
        blobClient,
        onConflict: collectConflicts(conflicts),
        now: conflictTimestamp,
      });

      await expect(service.pullOnce(session)).resolves.toEqual(
        pullResult({ cursor: 3, entriesApplied: 1, filesWritten: 1 }),
      );
      if (getConflictPolicy) expect(getConflictPolicy).not.toHaveBeenCalled();
      expect(await adapter.readBytes("Folder/note.md")).toEqual(new TextEncoder().encode(mergedBody));
      expect(conflicts).toEqual([]);
      expect(await getRemoteStateById(store, "entry-note")).toMatchObject({
        revision: 3,
        blobId: "blob-remote",
        hash: remoteHash,
      });
      expect(await getLocalStateById(store, "entry-note")).toMatchObject({
        blobId: expect.any(String),
        hash: mergedHash,
      });
      expect(await store.listDirtyEntries()).toMatchObject([
        {
          entryId: "entry-note",
          op: "upsert",
          baseRevision: 3,
          baseBlobId: "blob-remote",
          baseHash: remoteHash,
          hash: mergedHash,
        },
      ]);
      expect(await store.getBlob("blob-remote")).toMatchObject({ blobId: "blob-remote", hash: remoteHash });

      await store.close();
    },
  );

  it.each([undefined, "conflict-copy", "prefer-remote"] as const)(
    "resolves overlapping markdown edits with policy %s",
    async (policy) => {
      const store = createTestSyncStore();
      const baseBody = "one\n";
      const localBody = "local\n";
      const remoteBody = "remote\n";
      const localHash = await hashText(localBody);
      const remoteHash = await hashText(remoteBody);
      const adapter = createVaultAdapter({ "Folder/note.md": localBody });
      await seedPendingEdit(store, baseBody, localHash);

      const conflicts: PullConflictSummary[] = [];
      const { session, blobClient } = await servePage(3, [
        { ...testFile("note"), revision: 3, blobId: "blob-remote", hash: remoteHash, body: remoteBody },
      ]);

      const service = createPullService(store, adapter, {
        getConflictPolicy: policy === undefined ? undefined : () => policy,
        blobClient,
        onConflict: collectConflicts(conflicts),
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
      expect(adapter.text("Folder/note.md")).toBe(remoteBody);
      expect(adapter.text("Folder/note.sync-conflict-20260422-101112.md")).toBe(
        policy === "prefer-remote" ? null : localBody,
      );
      expect(await getRemoteStateById(store, "entry-note")).toMatchObject({
        revision: 3,
        blobId: "blob-remote",
        hash: remoteHash,
      });
      expect(await store.listDirtyEntries()).toEqual([]);
      expect(conflicts).toEqual([
        {
          entryId: "entry-note",
          reason: "local_pending_mutation",
          originalPath: "Folder/note.md",
          conflictPath: policy === "prefer-remote" ? null : "Folder/note.sync-conflict-20260422-101112.md",
        },
      ]);

      await store.close();
    },
  );

  it.each([undefined, "prefer-remote"] as const)(
    "resolves non-mergeable binary paths with policy %s",
    async (policy) => {
      const store = createTestSyncStore();
      const path = "Folder/image.png";
      const conflictPath = "Folder/image.sync-conflict-20260422-101112.png";
      const baseBytes = new Uint8Array([0, 1, 2, 3]);
      const localBytes = new Uint8Array([0, 1, 9, 3]);
      const remoteBytes = new Uint8Array([0, 8, 2, 3]);
      const localHash = await hashBytes(localBytes);
      const remoteHash = await hashBytes(remoteBytes);
      const adapter = createVaultAdapter({ [path]: localBytes });
      await seedPendingEdit(store, baseBytes, localHash, { entryId: "entry-image", path });

      const conflicts: PullConflictSummary[] = [];
      const { session, blobClient } = await servePage(3, [
        {
          entryId: "entry-image",
          revision: 3,
          blobId: "blob-remote",
          path,
          hash: remoteHash,
          body: remoteBytes,
        },
      ]);

      const service = createPullService(store, adapter, {
        getConflictPolicy: policy === undefined ? undefined : () => policy,
        blobClient,
        onConflict: collectConflicts(conflicts),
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
      expect(adapter.bytes(path)).toEqual(remoteBytes);
      expect(adapter.bytes(conflictPath)).toEqual(policy === "prefer-remote" ? null : localBytes);
      expect(await getRemoteStateById(store, "entry-image")).toMatchObject({
        revision: 3,
        blobId: "blob-remote",
        hash: remoteHash,
      });
      expect(await store.listDirtyEntries()).toEqual([]);
      expect(conflicts).toEqual([
        {
          entryId: "entry-image",
          reason: "local_pending_mutation",
          originalPath: path,
          conflictPath: policy === "prefer-remote" ? null : conflictPath,
        },
      ]);

      await store.close();
    },
  );
});

it("falls back on dense edits without retaining large line buffers in Wasm", async () => {
  const { initSync, wasmBase64 } = await import("../../wasm/bindings.js");
  const { memory } = initSync({ module: Uint8Array.from(atob(wasmBase64), c => c.charCodeAt(0)) });
  const store = createTestSyncStore();
  try {
    const base = "a\n".repeat(500_000);
    const local = base + "local";
    const remote = base + "remote";
    await seedPendingEdit(store, base, await hashText(local));
    const vault = createVaultAdapter({ "Folder/note.md": local });
    const { session, blobClient } = await servePage(3, [
      { ...testFile("note"), revision: 3, blobId: "remote", hash: await hashText(remote), body: remote },
    ]);
    const service = createPullService(store, vault, { blobClient });
    const before = memory.buffer.byteLength;
    expect((await service.pullOnce(session)).conflictsCreated).toBe(1);
    expect(memory.buffer.byteLength - before).toBeLessThan(8 * 1024 * 1024);
  } finally {
    await store.close();
  }
});
