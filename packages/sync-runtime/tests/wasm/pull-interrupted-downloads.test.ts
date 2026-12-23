import { testPull } from "../support/operations";
import * as crypto from "node:crypto";
import { decryptSyncBlob } from "../support/crypto";
import { encodeBase64 } from "@synch/vault-crypto";
import { describe, expect, it, vi } from "bun:test";
import { createTestContentRuntime } from "../support/fixtures/content-runtime";
import { createTestSyncStore } from "../support/memory/in-memory-sync-store";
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

const encode = (value: string) => new TextEncoder().encode(value);
const remote = "A\nb\nC\nd\ne\n";
const partial = remote.slice(0, -2);

async function fixture(path: string) {
  const store = createTestSyncStore();
  const vault = createVaultAdapter();
  const adapter = {
    ...vault,
    async writeBytesIfAbsent(path: string, bytes: Uint8Array) {
      if (vault.files.has(path)) return false;
      vault.files.set(path, bytes.slice());
      return true;
    },
  };
  const hash = await hashText(remote);
  const commit = await remoteCommit({
    entryId: "entry",
    cursor: 3,
    revision: 3,
    blobId: "remote",
    path,
    hash,
  });
  const deps = {
    getSyncStore: () => store,
    getRemoteVaultKey: () => TEST_VAULT_KEY,
    contentRuntime: createTestContentRuntime(),
    getSyncToken: async () => createToken(),
    vaultAdapter: adapter,
    blobClient: createBlobClient({
      blobs: { remote: await encryptTestBlob("remote", encode(remote)) },
    }),
  };
  return {
    store,
    runtime: deps.contentRuntime,
    adapter,
    service: () => testPull(deps),
    async interruptDownload() {
      const interrupt = async () => {
        adapter.files.set(path, encode(partial));
        throw new Error("interrupted write");
      };
      vi.spyOn(adapter, "writeBytesIfAbsent").mockImplementationOnce(interrupt);
      await expect(testPull(deps).pullOnce(singlePageSession(3, [commit]))).rejects.toThrow(
        "interrupted write",
      );
    },
    session: () => singlePageSession(3, [commit]),
  };
}

async function attachment(path: string, bytes: Uint8Array) {
  const test = await fixture(path);
  test.adapter.files.set(path, bytes);
  const hash = crypto.createHash("sha256").update(bytes).digest("hex");
  await test.store.upsertEntry({
    entryId: "entry",
    path,
    hash,
    revision: 2,
    blobId: "original",
    deleted: false,
    updatedAt: 2,
  });
  return { ...test, hash };
}

describe("interrupted download recovery", () => {
  it.each(["mtime", "ctime"] as const)(
    "preserves a replacement that changes only %s during the final hash",
    async (field) => {
      const path = "picture.bin";
      const t = await attachment(path, encode("original"));
      const times = { mtime: 1, ctime: 1 };
      Object.assign(t.adapter, {
        statFile: async (name: string) => ({ size: await t.adapter.getFileSize(name), ...times }),
      });
      const put = t.store.fileWriteJournal.put.bind(t.store.fileWriteJournal);
      vi.spyOn(t.store.fileWriteJournal, "put").mockImplementationOnce(async (intent) => {
        await put(intent);
        const hash = t.runtime.hashAndReturnBytes.bind(t.runtime);
        vi.spyOn(t.runtime, "hashAndReturnBytes").mockImplementationOnce(async (bytes) => {
          t.adapter.files.set(path, encode("replaced"));
          times[field]++;
          return hash(bytes);
        });
      });
      await t.service().pullOnce(t.session());
      expect(times[field]).toBe(2);
      expect([...t.adapter.files.keys()].map((name) => t.adapter.text(name))).toContain("replaced");
      expect(await t.store.fileWriteJournal.listEntryIds()).toEqual([]);
    },
  );

  it("backs up a large attachment and preserves a concurrent edit", async () => {
    const path = "picture.bin";
    const t = await attachment(path, new Uint8Array(5 * 1024 * 1024).fill(42));
    const read = vi.spyOn(t.adapter, "readBytes");
    const write = vi
      .spyOn(t.adapter, "writeBinary")
      .mockRejectedValueOnce(new Error("interrupted write"));
    await expect(t.service().pullOnce(t.session())).rejects.toThrow("interrupted write");
    expect(write).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalled();
    const intent = await t.store.fileWriteJournal.get("entry");
    if (intent?.kind !== "download" || !(intent.source?.ciphertext instanceof Uint8Array)) {
      throw new Error("Expected encrypted source backup");
    }
    const restored = await decryptSyncBlob(TEST_VAULT_KEY, intent.source.ciphertext, {
      blobId: intent.source.blobId,
    });
    expect(crypto.createHash("sha256").update(restored).digest("hex")).toBe(t.hash);
    t.adapter.files.set(path, encode("independent edit"));
    await t.service().recoverPendingWrites();
    expect(t.adapter.text(path)).toBe("independent edit");
  });

  it("recovers a legacy Base64 download journal", async () => {
    const path = "picture.bin";
    const t = await fixture(path);
    await t.interruptDownload();
    const intent = await t.store.fileWriteJournal.get("entry");
    if (intent?.kind !== "download" || !(intent.target.ciphertext instanceof Uint8Array)) {
      throw new Error("Expected binary recovery ciphertext");
    }
    await t.store.fileWriteJournal.put({
      ...intent,
      target: { ...intent.target, ciphertext: encodeBase64(intent.target.ciphertext) },
    });
    await t.service().recoverPendingWrites();
    expect(t.adapter.text(path)).toBe(remote);
    expect(await t.store.fileWriteJournal.listEntryIds()).toEqual([]);
  });
});

describe("host-managed attachment replacement", () => {
  const path = "picture.bin";

  it("journals only digests and releases the original after the database commits", async () => {
    const t = await attachment(path, encode("original"));
    const write = vi.spyOn(t.adapter, "writeBinary");
    const targetHash = await hashText(remote);
    const put = vi.spyOn(t.store.fileWriteJournal, "put");
    const order: string[] = [];
    Object.assign(t.adapter, {
      recoverInterruptedWrites: async () => {
        order.push("recover");
      },
      replaceAttachment: async (
        op: string,
        name: string,
        expected: string,
        target: string,
        bytes: Uint8Array,
      ) => {
        order.push("capture");
        expect([name, expected, target]).toEqual([path, t.hash, targetHash]);
        expect(bytes).toEqual(encode(remote));
        const intent = await t.store.fileWriteJournal.get("entry");
        expect(intent).toMatchObject({
          kind: "download",
          capturedHash: t.hash,
          journalId: op,
          source: null,
        });
        if (intent?.kind !== "download") throw new Error("Missing download intent");
        expect(intent.target.ciphertext).toBeUndefined();
        t.adapter.files.set(path, bytes.slice());
        return true;
      },
      finishReplacement: async (op: string) => {
        order.push("commit");
        expect(await t.store.getEntryById("entry")).toMatchObject({
          revision: 3,
          hash: targetHash,
        });
        expect(await t.store.fileWriteJournal.get("entry")).toMatchObject({ journalId: op });
      },
    });
    await t.service().pullOnce(t.session());
    expect(order).toEqual(["recover", "capture", "commit"]);
    expect(write).not.toHaveBeenCalled();
    expect(put).toHaveBeenCalledOnce();
    expect(await t.store.fileWriteJournal.listEntryIds()).toEqual([]);
  });

  it.each(["original", remote, partial, "later edit"])(
    "reconciles a host-restored file without writing it again (%s)",
    async (value) => {
      const t = await attachment(path, encode("original"));
      const write = vi.spyOn(t.adapter, "writeBinary");
      const finish = vi.fn();
      let captured = false;
      Object.assign(t.adapter, {
        recoverInterruptedWrites: async () => {
          if (captured) t.adapter.files.set(path, encode(value));
        },
        replaceAttachment: async () => {
          captured = true;
          t.adapter.files.delete(path);
          throw new Error("interrupted capture");
        },
        finishReplacement: finish,
      });
      await expect(t.service().pullOnce(t.session())).rejects.toThrow("interrupted capture");
      expect(await t.store.fileWriteJournal.listEntryIds()).toEqual(["entry"]);
      await t.service().recoverPendingWrites();
      expect(t.adapter.text(path)).toBe(value);
      expect(await t.store.fileWriteJournal.listEntryIds()).toEqual([]);
      expect((await t.store.getEntryById("entry"))?.revision).toBe(value === remote ? 3 : 2);
      expect(await t.store.getCursor()).toBe(0);
      expect(write).not.toHaveBeenCalled();
      expect(finish).not.toHaveBeenCalled();
    },
  );
});
