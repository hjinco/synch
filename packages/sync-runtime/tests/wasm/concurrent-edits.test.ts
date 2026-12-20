import { testPull, type PullDeps } from "../support/operations";
import { decodeBase64 } from "@synch/vault-crypto";
import { describe, expect, it, vi } from "bun:test";
import { createTestContentRuntime } from "../support/fixtures/content-runtime";
import { createDeferred } from "../support/clock/deferred";
import { createTestSyncStore } from "../support/memory/in-memory-sync-store";
import { syncedEntry } from "../support/fixtures/sync";
import { decryptSyncBlob, decryptSyncMetadata } from "../support/crypto";
import { testEvents } from "../support/events";
import {
  createBlobClient,
  createToken,
  createVaultAdapter,
  encryptTestBlob,
  hashText,
  remoteCommit,
  singlePageSession,
  TEST_VAULT_KEY,
} from "../support/scenarios/pull";
import { getLocalStateById, getRemoteStateById } from "../support/entries";

const encode = (value: string) => new TextEncoder().encode(value);

async function fixture(options: { remote?: string; path?: string; remotePath?: string } = {}) {
  const {
    remote = "Remote title\n\noriginal line\n",
    path = "note.md",
    remotePath = path,
  } = options;
  const base = "Title\n\noriginal line\n";
  const local = "Title\n\nlocal line\n";
  const store = createTestSyncStore();
  const adapter = createVaultAdapter({ [path]: base });
  const contentRuntime = createTestContentRuntime();
  const deps = {
    contentRuntime,
    getSyncStore: () => store,
    getRemoteVaultKey: () => TEST_VAULT_KEY,
  };
  await store.upsertEntry(
    syncedEntry({ entryId: "note", path, revision: 2, blobId: "base", hash: await hashText(base) }),
  );
  await store.putBlob({
    blobId: "base",
    hash: await hashText(base),
    encryptedBytes: await encryptTestBlob("base", encode(base)),
    role: "remote",
    refEntryId: "note",
    cachedAt: 1,
  });
  const commit = await remoteCommit({
    cursor: 90,
    entryId: "note",
    revision: 3,
    blobId: "remote",
    path: remotePath,
    text: remote,
  });
  const blobClient = createBlobClient({
    blobs: { remote: await encryptTestBlob("remote", encode(remote)) },
  });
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
  async function recordEdit() {
    const bytes = encode(local);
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
    local,
    recordEdit,
    createPull,
  };
}

async function expectMerged(
  test: Awaited<ReturnType<typeof fixture>>,
  body = "Remote title\n\nlocal line\n",
) {
  expect(test.adapter.text("note.md")).toBe(body);
  expect((await getRemoteStateById(test.store, "note"))?.revision).toBe(3);
  const pending = await test.store.getDirtyEntryMutation("note");
  expect(pending).toMatchObject({ baseRevision: 3, hash: await hashText(body) });
  expect(
    await decryptSyncMetadata(TEST_VAULT_KEY, pending!.encryptedMetadata, {
      entryId: "note",
      revision: 4,
      op: "upsert",
      blobId: pending!.blobId,
    }),
  ).toEqual({ path: "note.md", hash: await hashText(body) });
}

describe("local edits overlapping remote sync", () => {
  it("round-trips the physical path through the JS download journal", async () => {
    const source = "folder/note.md";
    const destination = "Folder/note.md";
    const test = await fixture({ path: source, remotePath: destination });
    const { adapter, store } = test;
    const disk = (path: string) => path.toLowerCase();
    const isOnlyChild = vi.fn(async () => false);
    const pull = test.createPull({
      vaultAdapter: {
        ...adapter,
        statKind: (path) => adapter.statKind(disk(path)),
        exists: (path) => adapter.exists(disk(path)),
        readBytes: (path) => adapter.readBytes(disk(path)),
        getFileSize: (path) => adapter.getFileSize(disk(path)),
        areSameFilePaths: async (a, b) => disk(a) === disk(b),
        isOnlyChild,
        async writeText(path, body) {
          await adapter.writeText(disk(path), body);
          throw new Error("interrupted write");
        },
      },
    });
    await expect(pull.pullOnce(test.session())).rejects.toThrow("interrupted write");
    expect(isOnlyChild).toHaveBeenCalledWith(source);
    expect(await store.fileWriteJournal.get("note")).toMatchObject({
      kind: "download",
      path: destination,
      localPath: source,
    });
    await pull.recoverPendingWrites();
    expect(await getLocalStateById(store, "note")).toMatchObject({ path: source });
  });

  it("uses the host's key method to merge an edit the watcher has not recorded", async () => {
    const test = await fixture();
    const host = {
      ...test.deps,
      vaultAdapter: test.adapter,
      blobClient: test.blobClient,
      getSyncToken: async () => createToken(),
      vaultKey: TEST_VAULT_KEY,
      getRemoteVaultKey() {
        return this.vaultKey;
      },
    };
    await test.adapter.writeText("note.md", test.local);
    await testPull(host).pullOnce(test.session());

    await expectMerged(test);
    expect(await test.store.getCursor()).toBe(90);
  });

  it("round-trips encrypted merge bytes and the staged copy identifier through JS", async () => {
    const test = await fixture({ remote: "원격 제목\n\noriginal line\n" });
    const { merged, partial } = await interruptMergeWrite(test, "원격 제목\n\nlocal line\n");

    const intent = (await test.store.fileWriteJournal.get("note"))!;
    if (intent.kind === "download") throw new Error("Expected a text merge");
    const staged = intent.staged!;
    expect(
      new TextDecoder().decode(
        await decryptSyncBlob(TEST_VAULT_KEY, decodeBase64(staged.sourceCiphertext), {
          blobId: staged.sourceBlobId,
        }),
      ),
    ).toBe(test.local);
    expect(
      new TextDecoder().decode(
        await decryptSyncBlob(TEST_VAULT_KEY, decodeBase64(staged.mergedCiphertext), {
          blobId: intent.mutation.blobId,
        }),
      ),
    ).toBe(merged);
    expect(JSON.stringify(intent)).not.toContain("local line");

    const discardStagedWrite = vi.fn(async (_id: string) => {});
    let copyOperation: string | undefined;
    const restart = () =>
      test.createPull({
        vaultAdapter: {
          ...test.adapter,
          async writeBytesIfAbsent(path, bytes, operationId) {
            if (await test.adapter.exists(path)) return false;
            await test.adapter.writeBinary(path, bytes);
            copyOperation = operationId;
            throw new Error("interrupted copy");
          },
          discardStagedWrite,
        },
      });
    await expect(restart().pullOnce(test.session())).rejects.toThrow("interrupted copy");
    expect(copyOperation).toEqual(expect.any(String));
    await restart().pullOnce(test.session());
    expect(discardStagedWrite).toHaveBeenCalledWith(copyOperation);
    await expectMerged(test, merged);
    const copies = [...test.adapter.files.keys()].filter((path) => path.includes("sync-conflict"));
    expect(copies.map((path) => test.adapter.bytes(path))).toEqual([partial]);
    expect(await test.store.fileWriteJournal.listEntryIds()).toEqual([]);
  });

  async function interruptMergeWrite(test: Awaited<ReturnType<typeof fixture>>, merged: string) {
    await test.recordEdit();
    const partial = encode(merged).slice(0, 2);
    vi.spyOn(test.adapter, "writeText").mockImplementationOnce(async (path) => {
      test.adapter.files.set(path, partial);
      throw new Error("interrupted write");
    });
    await expect(test.pull.pullOnce(test.session())).rejects.toThrow("interrupted write");
    return { merged, partial };
  }

  it("passes the source bytes and path to the host comparison callback during replay", async () => {
    const test = await fixture({ remote: "원격 제목\n\noriginal line\n" });
    const { partial } = await interruptMergeWrite(test, "원격 제목\n\nlocal line\n");
    const canCompareTextForWrite = vi.fn(() => false);
    const restarted = test.createPull({
      vaultAdapter: { ...test.adapter, canCompareTextForWrite },
    });
    await restarted.pullOnce(test.session());
    expect(canCompareTextForWrite).toHaveBeenCalledWith(partial, "note.md");
    expect(test.adapter.bytes("note.md")).toEqual(partial);
  });

  it("shares path locks across JS writers on one store while unrelated edits proceed", async () => {
    const test = await fixture();
    test.adapter.files.set("note.md", encode(test.local));
    const saving = createDeferred();
    const release = createDeferred();
    const transact = test.store.transactEntries.bind(test.store);
    vi.spyOn(test.store, "transactEntries").mockImplementationOnce(async (reads, decide) => {
      saving.resolve();
      await release.promise;
      return transact(reads, decide);
    });
    const edit = test.recorder.edit("note.md", encode(test.local));
    await saving.promise;
    const reading = createDeferred();
    const readBytes = test.adapter.readBytes.bind(test.adapter);
    const read = vi.spyOn(test.adapter, "readBytes").mockImplementationOnce((...args) => {
      reading.resolve();
      return readBytes(...args);
    });
    const pull = test.pull.pullOnce(test.session());
    try {
      await reading.promise;
      expect(read).toHaveBeenCalled();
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
