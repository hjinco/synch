import { wasmRuntime } from "../../wasm";
import { testPull } from "../../test-support/operations";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decryptSyncBlob } from "../../crypto/crypto";
import { encodeBase64 } from "@synch/vault-crypto";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createTestContentRuntime } from "../../test-support/fixtures/content-runtime";
import { createTestSyncStore } from "../../test-support/memory/in-memory-sync-store";
import { testEvents } from "../../test-support/events";
import {
  createBlobClient,
  createToken,
  createVaultAdapter,
  encryptTestBlob,
  hashText,
  remoteCommit,
  singlePageSession,
  TEST_VAULT_KEY,
} from "../../test-support/scenarios/pull";
import { getLocalStateById, getRemoteStateById } from "../../test-support/entries";

const chunkBytes = wasmRuntime().fileChunkBytes();

const encode = (value: string) => new TextEncoder().encode(value);
const base = "a\nb\nc\nd\ne\n";
const remote = "A\nb\nC\nd\ne\n";
const partial = remote.slice(0, -2);
const local = "A\nb\nc\nd\ne\n";

async function fixture(path: string, create = false, contentRuntime = createTestContentRuntime(), incoming = remote) {
  const store = createTestSyncStore();
  const vault = createVaultAdapter(create ? {} : { [path]: base });
  const adapter = {
    ...vault,
    async writeBytesIfAbsent(path: string, bytes: Uint8Array) {
      if (vault.files.has(path)) return false;
      vault.files.set(path, bytes.slice());
      return true;
    },
  };
  const hash = await hashText(incoming);
  if (!create) {
    const hash = await hashText(base);
    await store.upsertEntry({
      entryId: "entry", path, hash, revision: 2, blobId: "base", deleted: false, updatedAt: 2,
    });
    await store.putBlob({
      blobId: "base", hash, role: "remote", refEntryId: "entry", cachedAt: 2,
      encryptedBytes: await encryptTestBlob("base", encode(base)),
    });
  }
  const commit = await remoteCommit({
    entryId: "entry",
    cursor: 3,
    revision: 3,
    blobId: "remote",
    path,
    hash,
  });
  const deps = {
    getSyncStore: () => store, getRemoteVaultKey: () => TEST_VAULT_KEY,
    contentRuntime, getSyncToken: async () => createToken(), vaultAdapter: adapter,
    blobClient: createBlobClient({ blobs: { remote: await encryptTestBlob("remote", encode(incoming)) } }),
  };
  return {
    store,
    adapter,
    service: () => testPull(deps),
    recorder: testEvents(deps),
    session: () => singlePageSession(3, [commit]),
  };
}

describe("interrupted download recovery", () => {
  it.each(["snapshot", "backup", "final check"])("replans a native read race during %s", async phase => {
    const directory = await fs.mkdtemp(join(tmpdir(), "synch-race-"));
    onTestFinished(() => fs.rm(directory, { recursive: true, force: true }));
    const path = "picture.bin";
    const resolve = (name: string) => join(directory, name);
    const bytes = new Uint8Array(chunkBytes + 1);
    await fs.writeFile(resolve(path), bytes);
    let injected = false;
    let journaled = false;
    let encrypting = false;
    const runtime = createTestContentRuntime({ nativeFiles: {
      resolve,
      crypto: { ...crypto, createCipheriv(...args) {
        encrypting = true;
        return crypto.createCipheriv(...args);
      } },
      fs: { open: fs.open, async stat(filename) {
        const stat = await fs.stat(filename);
        const stage = journaled ? "final check" : encrypting ? "backup" : "snapshot";
        encrypting = false;
        if (!injected && stage === phase) {
          injected = true;
          stat.mtimeMs++;
        }
        return stat;
      } },
    } });
    const t = await fixture(path, false, runtime);
    t.adapter.files.set(path, bytes);
    await t.store.upsertEntry({
      entryId: "entry", path, hash: crypto.createHash("sha256").update(bytes).digest("hex"),
      revision: 2, blobId: "original", deleted: false, updatedAt: 2,
    });
    const put = t.store.textMerges.put.bind(t.store.textMerges);
    vi.spyOn(t.store.textMerges, "put").mockImplementation(async intent => {
      expect(await t.store.textMerges.listEntryIds()).toEqual([]);
      journaled = true;
      await put(intent);
    });
    await t.service().pullOnce(t.session());
    expect(injected).toBe(true);
    expect(t.adapter.text(path)).toBe(remote);
    expect(await t.store.textMerges.listEntryIds()).toEqual([]);
  });

  it("admits recovery before reading the journal and loads each intent once", async () => {
    const runtime = createTestContentRuntime({ maxBytesInFlight: 1024 });
    const incoming = remote + "x".repeat(chunkBytes);
    const t = await fixture("picture.bin", true, runtime, incoming);
    vi.spyOn(t.adapter, "writeBytesIfAbsent").mockImplementationOnce(async path => {
      t.adapter.files.set(path, encode(partial));
      throw new Error("interrupted");
    });
    await expect(t.service().pullOnce(t.session())).rejects.toThrow("interrupted");
    const get = vi.spyOn(t.store.textMerges, "get");
    const held = await runtime.reserve(1);
    const recovery = t.service().recoverPendingWrites();
    try {
      await vi.waitFor(() => expect(runtime.hasWaitingReservations).toBe(true));
      expect(get).not.toHaveBeenCalled();
    } finally {
      held.release();
      await recovery;
    }
    expect(get).toHaveBeenCalledOnce();
    expect(t.adapter.text("picture.bin")).toBe(incoming);
  });

  it.each(["store", "rules"])("leaves the journal for retry if the %s changes during replay", async change => {
    const path = "note.md";
    const t = await fixture(path, true);
    vi.spyOn(t.adapter, "writeBytesIfAbsent").mockImplementationOnce(async () => {
      t.adapter.files.set(path, encode(partial));
      throw new Error("interrupted");
    });
    await expect(t.service().pullOnce(t.session())).rejects.toThrow("interrupted");
    const journal = await t.store.textMerges.get("entry");
    expect(journal?.kind).toBe("download");

    const onError = vi.fn();
    const onRetryScheduled = vi.fn();
    const loop = t.service().openLoop(t.session(), { onError, onRetryScheduled });
    vi.spyOn(t.store.textMerges, "get").mockImplementationOnce(async () => {
      if (change === "store") {
        loop.schedule.detachStore();
        loop.schedule.setStore(t.store);
      } else {
        loop.schedule.invalidateDeviceFileRules();
      }
      return journal;
    });
    try {
      await loop.start();
      await loop.requestPull();
      if (change === "store") {
        expect(onError.mock.calls[0]?.[0]).toEqual(new Error("Sync store changed during recovery."));
      } else {
        expect(onRetryScheduled).toHaveBeenCalledOnce();
        expect(onError).not.toHaveBeenCalled();
      }
      expect(t.adapter.text(path)).toBe(partial);
      expect(t.adapter.conflictPaths()).toEqual([]);
      expect(await t.store.textMerges.get("entry")).toEqual(journal);
      expect(await t.store.getCursor()).toBe(0);
    } finally {
      await loop.schedule.dispose();
    }
    await t.service().recoverPendingWrites();
    expect(t.adapter.text(path)).toBe(remote);
    expect(t.adapter.conflictPaths().map(name => t.adapter.text(name))).toEqual([partial]);
    expect(await t.store.textMerges.listEntryIds()).toEqual([]);
  });

  it("updates a read-only replica without replaying or creating write journals", async () => {
    const path = "note.md";
    const t = await fixture(path);
    t.adapter.files.set(path, encode(local));
    const recover = vi.fn(async () => {});
    Object.assign(t.adapter, { recoverInterruptedWrites: recover });
    const journalWrite = vi.spyOn(t.store.textMerges, "put");

    await t.service().pullOnlyOnce(t.session());

    expect(recover).not.toHaveBeenCalled();
    expect(journalWrite).not.toHaveBeenCalled();
    expect(t.adapter.text(path)).toBe(remote);
    expect(t.adapter.conflictPaths()).toEqual([]);
    expect(await t.store.listDirtyEntries()).toEqual([]);
    expect(await t.store.getCursor()).toBe(3);
  });

  it.each(["create", "update", "remote-text"])(
    "recovers a truncated Markdown %s before a scan or push",
    async (kind) => {
      const path = "note.md";
      const t = await fixture(path, kind === "create");
      if (kind === "remote-text") {
        t.adapter.files.set(path, encode(local));
        await t.recorder.edit(path, encode(local));
      }
      const interrupt = async () => {
        t.adapter.files.set(path, encode(partial));
        throw new Error("interrupted write");
      };
      if (kind === "create") vi.spyOn(t.adapter, "writeBytesIfAbsent").mockImplementationOnce(interrupt);
      else vi.spyOn(t.adapter, "writeText").mockImplementationOnce(interrupt);
      await expect(t.service().pullOnce(t.session())).rejects.toThrow("interrupted write");
      expect((await t.store.textMerges.get("entry"))?.kind).toBe("download");

      const restarted = t.service();
      await restarted.recoverPendingWrites();
      expect(t.adapter.text(path)).toBe(remote);
      expect(await getRemoteStateById(t.store, "entry")).toMatchObject({
        revision: 3,
        hash: await hashText(remote),
      });
      expect(await t.store.listDirtyEntries()).toEqual([]);
      const copies = t.adapter.conflictPaths();
      expect(copies.map((name) => t.adapter.text(name))).toEqual([partial]);
      await restarted.pullOnce(t.session());
      expect(await t.store.getCursor()).toBe(3);
      expect(await t.store.listDirtyEntries()).toEqual([]);
    },
  );

  it.each([
    ["note.md", "Cannot recover download: content hash mismatch."],
    ["picture.bin", "Interrupted write has an invalid content hash."],
  ])("keeps the file and journal when recovered bytes fail verification for %s", async (path, message) => {
    const t = await fixture(path, true);
    vi.spyOn(t.adapter, "writeBytesIfAbsent").mockImplementationOnce(async () => {
      t.adapter.files.set(path, encode(partial));
      throw new Error("interrupted write");
    });
    await expect(t.service().pullOnce(t.session())).rejects.toThrow("interrupted write");
    const intent = await t.store.textMerges.get("entry");
    if (intent?.kind !== "download") throw new Error("Expected a download journal");
    const invalid = { ...intent, target: { ...intent.target, hash: await hashText("different") } };
    await t.store.textMerges.put(invalid);

    await expect(t.service().recoverPendingWrites()).rejects.toThrow(message);
    expect(t.adapter.text(path)).toBe(partial);
    expect(t.adapter.conflictPaths()).toEqual([]);
    expect(await t.store.textMerges.get("entry")).toEqual(invalid);
  });

  it("backs up a large desktop attachment without a whole plaintext read and preserves a concurrent edit", async () => {
    const directory = await fs.mkdtemp(join(tmpdir(), "synch-backup-"));
    onTestFinished(() => fs.rm(directory, { recursive: true, force: true }));
    const path = "picture.bin";
    const resolve = (name: string) => join(directory, name);
    const bytes = new Uint8Array(chunkBytes + 7).fill(42);
    await fs.writeFile(resolve(path), bytes);
    const hash = crypto.createHash("sha256").update(bytes).digest("hex");
    const runtime = createTestContentRuntime({ nativeFiles: { fs, crypto, resolve } });
    const t = await fixture(path, false, runtime);
    await t.store.upsertEntry({
      entryId: "entry", path, hash, revision: 2, blobId: "original", deleted: false, updatedAt: 2,
    });
    t.adapter.files.set(path, bytes);
    const read = vi.spyOn(t.adapter, "readBytes");
    const write = vi.spyOn(t.adapter, "writeBinary").mockRejectedValueOnce(new Error("interrupted write"));
    await expect(t.service().pullOnce(t.session())).rejects.toThrow("interrupted write");
    expect(write).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
    const intent = await t.store.textMerges.get("entry");
    if (intent?.kind !== "download" || !(intent.source?.ciphertext instanceof Uint8Array)) {
      throw new Error("Expected encrypted source backup");
    }
    const restored = await decryptSyncBlob(TEST_VAULT_KEY, intent.source.ciphertext, { blobId: intent.source.blobId });
    expect(crypto.createHash("sha256").update(restored).digest("hex")).toBe(hash);
    t.adapter.files.set(path, encode("independent edit"));
    await t.service().recoverPendingWrites();
    expect(t.adapter.text(path)).toBe("independent edit");
  });

  it("recovers a legacy Base64 download journal", async () => {
    const path = "picture.bin";
    const t = await fixture(path, true);
    vi.spyOn(t.adapter, "writeBytesIfAbsent").mockImplementationOnce(async () => {
      t.adapter.files.set(path, encode(partial));
      throw new Error("interrupted write");
    });
    await expect(t.service().pullOnce(t.session())).rejects.toThrow("interrupted write");
    const intent = await t.store.textMerges.get("entry");
    if (intent?.kind !== "download" || !(intent.target.ciphertext instanceof Uint8Array)) {
      throw new Error("Expected binary recovery ciphertext");
    }
    await t.store.textMerges.put({
      ...intent, target: { ...intent.target, ciphertext: encodeBase64(intent.target.ciphertext) },
    });
    await t.service().recoverPendingWrites();
    expect(t.adapter.text(path)).toBe(remote);
    expect(await t.store.textMerges.listEntryIds()).toEqual([]);
  });

  it.each(["interrupt", "save"])("preserves a binary recovery competing with another %s", async (action) => {
    const path = "picture.bin";
    const t = await fixture(path);
    vi.spyOn(t.adapter, "writeBinary").mockImplementationOnce(async (path) => {
      t.adapter.files.set(path, encode(partial));
      throw new Error("interrupted write");
    });
    await expect(t.service().pullOnce(t.session())).rejects.toThrow("interrupted write");
    const saved = encode("my independent binary edit");
    vi.spyOn(t.adapter, "writeBytesIfAbsent").mockImplementationOnce(async () => {
      expect(t.adapter.files.has(path)).toBe(false);
      if (action === "interrupt") throw new Error("lost power");
      t.adapter.files.set(path, saved);
      return false;
    });
    await expect(t.service().recoverPendingWrites()).rejects.toThrow();
    expect((await t.store.textMerges.get("entry"))?.kind).toBe("download");
    await t.service().recoverPendingWrites();
    expect(t.adapter.files.get(path)).toEqual(action === "interrupt" ? encode(remote) : saved);
    expect(await t.store.textMerges.listEntryIds()).toEqual([]);
    expect(await t.store.listDirtyEntries()).toEqual([]);
  });

  it("repairs a partial file at its new name before queueing the rename", async () => {
    const path = "note.md";
    const renamed = "renamed.md";
    const t = await fixture(path);
    vi.spyOn(t.adapter, "writeText").mockImplementationOnce(async () => {
      t.adapter.files.set(path, encode(partial));
      throw new Error("interrupted write");
    });
    await expect(t.service().pullOnce(t.session())).rejects.toThrow("interrupted write");
    await t.adapter.rename(path, renamed);
    await t.recorder.rename(path, renamed, await t.adapter.readBytes(renamed));

    const restarted = t.service();
    await restarted.recoverPendingWrites();
    await restarted.pullOnce(t.session());
    expect(t.adapter.text(path)).toBeNull();
    expect(t.adapter.text(renamed)).toBe(remote);
    expect(await t.store.listDirtyEntries()).toMatchObject([
      { entryId: "entry", op: "upsert", baseRevision: 3, hash: await hashText(remote) },
    ]);
    expect(await getLocalStateById(t.store, "entry")).toMatchObject({ path: renamed });
  });

  it("replans an ordinary write when an edit arrives during journal persistence", async () => {
    const path = "note.md";
    const t = await fixture(path);
    const put = t.store.textMerges.put.bind(t.store.textMerges);
    vi.spyOn(t.store.textMerges, "put").mockImplementationOnce(async (intent) => {
      await put(intent);
      t.adapter.files.set(path, encode(base.replace("e", "E")));
    });
    await t.service().pullOnce(t.session());
    expect(t.adapter.text(path)).toBe(remote.replace("e", "E"));
    expect(await t.store.getDirtyEntryMutation("entry")).toMatchObject({ baseRevision: 3 });
  });
});
