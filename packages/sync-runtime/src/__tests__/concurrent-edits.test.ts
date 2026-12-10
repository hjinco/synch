import { testPull, type PullDeps } from "../test-support/operations";
import { decodeBase64 } from "@synch/vault-crypto";
import { describe, expect, it, vi } from "vitest";
import { createTestContentRuntime } from "../test-support/fixtures/content-runtime";
import { createDeferred } from "../test-support/clock/deferred";
import { failEntryOp } from "../test-support/memory/entry-ops";
import { createTestSyncStore } from "../test-support/memory/in-memory-sync-store";
import { syncedEntry } from "../test-support/fixtures/sync";
import { decryptSyncBlob, decryptSyncMetadata } from "../test-support/crypto";
import { testEvents } from "../test-support/events";
import {
  createBlobClient,
  createToken,
  createVaultAdapter,
  encryptTestBlob,
  hashText,
  remoteCommit,
  singlePageSession,
  TEST_VAULT_KEY,
} from "../test-support/scenarios/pull";
import { getLocalStateById, getRemoteStateById } from "../test-support/entries";

const encode = (value: string) => new TextEncoder().encode(value);

async function fixture(remote = "Remote title\n\noriginal line\n", path = "note.md") {
  const base = "Title\n\noriginal line\n";
  const local = "Title\n\nlocal line\n";
  const store = createTestSyncStore();
  const adapter = createVaultAdapter({ [path]: base });
  const contentRuntime = createTestContentRuntime();
  const deps = { contentRuntime, getSyncStore: () => store, getRemoteVaultKey: () => TEST_VAULT_KEY };
  await store.upsertEntry(
    syncedEntry({ entryId: "note", path, revision: 2, blobId: "base", hash: await hashText(base) }),
  );
  await store.putBlob({
    blobId: "base", hash: await hashText(base), encryptedBytes: await encryptTestBlob("base", encode(base)),
    role: "remote", refEntryId: "note", cachedAt: 1,
  });
  const commit = await remoteCommit({
    cursor: 90,
    entryId: "note",
    revision: 3,
    blobId: "remote",
    path,
    text: remote,
  });
  const blobClient = createBlobClient({ blobs: { remote: await encryptTestBlob("remote", encode(remote)) } });
  const createPull = (overrides: Partial<PullDeps> = {}) =>
    testPull({
      ...deps,
      getSyncToken: async () => createToken(),
      vaultAdapter: adapter,
      blobClient,
      ...overrides,
    });
  const pull = createPull();
  const recorder = testEvents(deps);
  const session = () => singlePageSession(90, [commit]);
  async function recordEdit(body = local) {
    const bytes = encode(body);
    adapter.files.set(path, bytes);
    await recorder.edit(path, bytes);
  }
  return {
    store,
    adapter,
    deps,
    blobClient,
    pull,
    recorder,
    session,
    base,
    remote,
    local,
    recordEdit,
    createPull,
  };
}

async function expectMerged(test: Awaited<ReturnType<typeof fixture>>, body = "Remote title\n\nlocal line\n") {
  expect(test.adapter.text("note.md")).toBe(body);
  expect((await getRemoteStateById(test.store, "note"))?.revision).toBe(3);
  const pending = await test.store.getDirtyEntryMutation("note");
  expect(pending).toMatchObject({ baseRevision: 3, hash: await hashText(body) });
  expect(await decryptSyncMetadata(TEST_VAULT_KEY, pending!.encryptedMetadata, {
    entryId: "note", revision: 4, op: "upsert", blobId: pending!.blobId,
  })).toEqual({ path: "note.md", hash: await hashText(body) });
}

function caseInsensitive(adapter: ReturnType<typeof createVaultAdapter>) {
  const disk = (path: string) => path.toLowerCase();
  return {
    ...adapter,
    statKind: (path: string) => adapter.statKind(disk(path)),
    exists: (path: string) => adapter.exists(disk(path)),
    readBytes: (path: string) => adapter.readBytes(disk(path)),
    getFileSize: (path: string) => adapter.getFileSize(disk(path)),
    writeText: (path: string, body: string) => adapter.writeText(disk(path), body),
    remove: (path: string) => adapter.remove(disk(path)),
    rename: (from: string, to: string) => adapter.rename(disk(from), disk(to)),
    areSameFilePaths: async (from: string, to: string) => disk(from) === disk(to),
  };
}

describe("local edits overlapping remote sync", () => {
  it("keeps a remote case-only rename on a case-insensitive vault", async () => {
    const { adapter, deps, base, store } = await fixture();
    const aliasAdapter = caseInsensitive(adapter);
    const service = testPull({
      ...deps, getSyncToken: async () => createToken(), vaultAdapter: aliasAdapter,
      blobClient: createBlobClient({ blobs: { base: await encryptTestBlob("base", encode(base)) } }),
    });
    const commit = await remoteCommit({
      entryId: "note",
      cursor: 90,
      revision: 3,
      blobId: "base",
      path: "Note.md",
      text: base,
    });
    await service.pullOnce(singlePageSession(90, [commit]));
    expect(adapter.conflictPaths()).toEqual([]);
    expect(adapter.text("note.md")).toBe(base);
    expect(await store.getEntryById("note")).toMatchObject({ path: "Note.md", revision: 3 });
    expect(await store.listDirtyEntries()).toEqual([]);
  });

  it("recovers the physical spelling in a shared directory after an interrupted download", async () => {
    const source = "folder/note.md";
    const destination = "Folder/note.md";
    const { adapter, deps, store, blobClient, remote } = await fixture(undefined, source);
    adapter.files.set("folder/sibling.md", encode("sibling"));
    const vault = caseInsensitive(adapter);
    const options = { ...deps, getSyncToken: async () => createToken(), vaultAdapter: vault, blobClient };
    const commit = await remoteCommit({
      entryId: "note",
      cursor: 90,
      revision: 3,
      blobId: "remote",
      path: destination,
      text: remote,
    });
    vi.spyOn(vault, "writeText").mockImplementationOnce(async (path, body) => {
      await adapter.writeText(path.toLowerCase(), body);
      throw new Error("interrupted after write");
    });
    const session = singlePageSession(90, [commit]);
    await expect(testPull(options).pullOnce(session)).rejects.toThrow("interrupted after write");
    expect(await store.textMerges.listEntryIds()).toEqual(["note"]);
    await testPull(options).recoverPendingWrites();
    expect(await getLocalStateById(store, "note")).toMatchObject({
      path: source,
      hash: await hashText(remote),
    });
    expect(await getRemoteStateById(store, "note")).toMatchObject({ path: destination, revision: 3 });
    expect(await store.listDirtyEntries()).toEqual([]);
    expect(await store.textMerges.listEntryIds()).toEqual([]);
  });

  it("uses the host's key method to merge an edit the watcher has not recorded", async () => {
    const test = await fixture();
    const host = {
      ...test.deps,
      vaultAdapter: test.adapter,
      blobClient: test.blobClient,
      getSyncToken: async () => createToken(),
      vaultKey: TEST_VAULT_KEY,
      getRemoteVaultKey() { return this.vaultKey; },
    };
    await test.adapter.writeText("note.md", test.local);
    await testPull(host).pullOnce(test.session());

    await expectMerged(test);
    expect(await test.store.getCursor()).toBe(90);
  });

  it("round-trips the encrypted merge journal and preserves a partial UTF-8 character", async () => {
    const test = await fixture("원격 제목\n\noriginal line\n");
    const { merged, partial } = await interruptMergeWrite(test, "원격 제목\n\nlocal line\n");

    const intent = (await test.store.textMerges.get("note"))!;
    if (intent.kind === "download") throw new Error("Expected a text merge");
    const staged = intent.staged!;
    expect(new TextDecoder().decode(await decryptSyncBlob(TEST_VAULT_KEY,
      decodeBase64(staged.sourceCiphertext), { blobId: staged.sourceBlobId }))).toBe(test.local);
    expect(new TextDecoder().decode(await decryptSyncBlob(TEST_VAULT_KEY,
      decodeBase64(staged.mergedCiphertext), { blobId: intent.mutation.blobId }))).toBe(merged);
    expect(JSON.stringify(intent)).not.toContain("local line");

    await test.pull.pullOnce(test.session());
    await expectMerged(test, merged);
    const copies = [...test.adapter.files.keys()].filter((path) => path.includes("sync-conflict"));
    expect(copies.map((path) => test.adapter.bytes(path))).toEqual([partial]);
    expect(await test.store.textMerges.listEntryIds()).toEqual([]);
  });

  async function interruptMergeWrite(
    test: Awaited<ReturnType<typeof fixture>>,
    merged = "Remote title\n\nlocal line\n",
  ) {
    await test.recordEdit();
    const partial = encode(merged).slice(0, 2);
    vi.spyOn(test.adapter, "writeText").mockImplementationOnce(async (path) => {
      test.adapter.files.set(path, partial);
      throw new Error("interrupted write");
    });
    await expect(test.pull.pullOnce(test.session())).rejects.toThrow("interrupted write");
    return { merged, partial };
  }

  it("discards the staged write of a recovery copy saved before an interruption", async () => {
    const test = await fixture();
    const { merged, partial } = await interruptMergeWrite(test);
    const staged: string[] = [];
    const discarded: string[] = [];
    const service = () => test.createPull({
      vaultAdapter: {
        ...test.adapter,
        async writeBytesIfAbsent(path, bytes, operationId) {
          if (await test.adapter.exists(path)) return false;
          await test.adapter.writeBinary(path, bytes);
          if (!path.includes("sync-conflict")) return true;
          staged.push(operationId);
          throw new Error("lost power after saving the copy");
        },
        async discardStagedWrite(operationId) { discarded.push(operationId); },
      },
    });
    await expect(service().pullOnce(test.session())).rejects.toThrow("lost power");
    await service().pullOnce(test.session());
    await expectMerged(test, merged);
    const copies = [...test.adapter.files.keys()].filter((path) => path.includes("sync-conflict"));
    expect(copies.map((path) => test.adapter.bytes(path))).toEqual([partial]);
    expect(staged).toHaveLength(1);
    expect(discarded).toContain(staged[0]);
  });

  it.each(["prefer-remote", "conflict-copy"] as const)(
    "preserves a concurrent byte change when the host cannot compare the source (%s)",
    async (policy) => {
      const test = await fixture();
      const local = "Title\n\nlocal \uFFFD line\n";
      const merged = "Remote title\n\nlocal \uFFFD line\n";
      await test.recordEdit(local);
      const malformed = Uint8Array.from([...encode("Title\n\nlocal "), 255, ...encode(" line\n")]);
      const write = test.adapter.writeBinary.bind(test.adapter);
      vi.spyOn(test.adapter, "writeBinary").mockImplementationOnce(async (path, bytes) => {
        test.adapter.files.set("note.md", malformed);
        await write(path, bytes);
      });
      const pull = test.createPull({
        getConflictPolicy: () => policy,
        vaultAdapter: { ...test.adapter, canCompareTextForWrite: () => false },
      });
      await pull.pullOnce(test.session());
      expect(await test.store.getCursor()).toBe(90);
      expect(test.adapter.bytes("note.md")).toEqual(malformed);
      const copies = [...test.adapter.files.keys()].filter((path) => path.includes("sync-conflict"));
      expect(copies.map((path) => test.adapter.text(path))).toEqual([merged]);
      const pending = await test.store.getDirtyEntryMutation("note");
      expect(pending).toMatchObject({
        baseRevision: 3, hash: await test.deps.contentRuntime.hash(malformed.slice()),
      });
      await pull.pullOnce(test.session());
      expect(await test.store.getDirtyEntryMutation("note")).toEqual(pending);
      expect(test.adapter.files.size).toBe(2);
    },
  );

  it("preserves a partial UTF-8 character when a text-only host cannot safely repair it", async () => {
    const test = await fixture("원격 제목\n\noriginal line\n");
    await test.recordEdit();
    const merged = "원격 제목\n\nlocal line\n";
    const partial = encode(merged).slice(0, 1);
    vi.spyOn(test.adapter, "writeText").mockImplementationOnce(async (path) => {
      test.adapter.files.set(path, partial);
      throw new Error("interrupted write");
    });
    await expect(test.pull.pullOnce(test.session())).rejects.toThrow("interrupted write");
    const restarted = test.createPull({
      vaultAdapter: { ...test.adapter, canCompareTextForWrite: () => false },
    });
    await restarted.pullOnce(test.session());
    expect(test.adapter.bytes("note.md")).toEqual(partial);
    const copies = [...test.adapter.files.keys()].filter((path) => path.includes("sync-conflict"));
    expect(copies.map((path) => test.adapter.text(path))).toEqual([merged]);
    expect(await test.store.getDirtyEntryMutation("note")).toMatchObject({
      baseRevision: 3, hash: await test.deps.contentRuntime.hash(partial.slice()),
    });
    expect(await test.store.textMerges.listEntryIds()).toEqual([]);
  });

  it("finishes a preserved-source merge after a save takes the conflict path and the DB commit fails", async () => {
    const test = await fixture();
    const local = "Title\n\nlocal \uFFFD\n";
    const merged = "Remote title\n\nlocal \uFFFD\n";
    await test.recordEdit(local);
    const malformed = Uint8Array.of(255);
    let raced = false;
    const service = () =>
      test.createPull({
        getConflictPolicy: () => "prefer-remote",
        vaultAdapter: {
          ...test.adapter, canCompareTextForWrite: () => false,
          async writeBytesIfAbsent(path, bytes) {
            if (!raced) {
              raced = true;
              test.adapter.files.set(path, encode("other note"));
              test.adapter.files.set("note.md", malformed);
              return false;
            }
            if (await test.adapter.exists(path)) return false;
            await test.adapter.writeBinary(path, bytes);
            return true;
          },
        },
      });
    failEntryOp(test.store, "reconcile", new Error("interrupted commit"));
    await expect(service().pullOnce(test.session())).rejects.toThrow("interrupted commit");
    await service().pullOnce(test.session());
    expect(test.adapter.bytes("note.md")).toEqual(malformed);
    const copies = [...test.adapter.files.keys()].filter((path) => path.includes("sync-conflict"));
    expect(copies.map((path) => test.adapter.text(path))).toEqual(["other note", merged]);
    expect(await test.store.getDirtyEntryMutation("note")).toMatchObject({
      baseRevision: 3, hash: await test.deps.contentRuntime.hash(malformed.slice()),
    });
    expect(await test.store.textMerges.listEntryIds()).toEqual([]);
  });

  it("does not persist base 2 after pull applies revision 3 while a local mutation is being built", async () => {
    const test = await fixture();
    test.adapter.files.set("note.md", encode(test.local));
    const saving = createDeferred();
    const release = createDeferred();
    const transact = test.store.transactEntries.bind(test.store);
    vi.spyOn(test.store, "transactEntries").mockImplementationOnce(async (reads, decide) => {
      saving.resolve();
      await release.promise;
      return await transact(reads, (rows, hashes) => {
        const writes = decide(rows, hashes);
        expect(writes?.put[0]?.pendingBaseRevision).toBe(2);
        return writes;
      });
    });
    const edit = test.recorder.edit("note.md", encode(test.local));
    await saving.promise;
    const read = vi.spyOn(test.adapter, "readBytes");
    const pull = test.pull.pullOnce(test.session());
    try {
      await vi.waitFor(() => expect(read).toHaveBeenCalled());
      // Another writer on the same store still proceeds on a separate file.
      // One runtime's own vault events run in order, so use a second recorder.
      await testEvents(test.deps).edit("other.txt", encode("independent"));
      expect((await getRemoteStateById(test.store, "note"))?.revision).toBe(2);
    } finally {
      release.resolve();
    }
    await Promise.all([edit, pull]);
    await expectMerged(test);
    expect(await test.store.getCursor()).toBe(90);
  });

  it("exposes the local state change error code when Wasm runs out of retries", async () => {
    const test = await fixture();
    const download = test.blobClient.downloadBlob.bind(test.blobClient);
    let edit = 0;
    vi.spyOn(test.blobClient, "downloadBlob").mockImplementation(async (...args) => {
      test.adapter.files.set("note.md", encode(`local edit ${++edit}`));
      return download(...args);
    });
    await expect(test.pull.pullOnce(test.session())).rejects.toMatchObject({
      code: "local_sync_state_changed",
    });
  });
});
