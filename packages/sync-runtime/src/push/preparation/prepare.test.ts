import { createTestContentRuntime } from "../../test-support/fixtures/content-runtime";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { encodeUtf8, hashBytes } from "../../content/content";
import { createTestSyncStore } from "../../test-support/memory/in-memory-sync-store";
import type { PendingMutationRow } from "../../store/records";
import { PushMutationPreparer } from "./prepare";
import { PushBlobRetryCache } from "../../content-storage/retry-cache";
import { createSyncCryptoContext, encryptedSyncBlobSize } from "../../crypto/crypto";
import { BytesInFlightBudget } from "../../content/bytes-in-flight";
import { SyncContentRuntime } from "../../content/content-runtime";
import { createToken, encryptMutationMetadata, TEST_VAULT_KEY } from "../__tests__/helpers";

describe("PushMutationPreparer encrypted payload retention", () => {
  it("blocks a Windows-incompatible path before reading or uploading content", async () => {
    const fixture = await createRetryFixture("Notes/a:b.md");
    try {
      await expect(fixture.prepare()).resolves.toEqual({
        kind: "blocked",
        reason: "incompatible_path",
      });
      expect(fixture.encrypt).not.toHaveBeenCalled();
      expect(fixture.upload).not.toHaveBeenCalled();
      expect(await fixture.store.getDirtyEntryMutation(fixture.mutation.entryId)).toMatchObject({
        status: "blocked",
        blockedReason: "incompatible_path",
      });
    } finally {
      await fixture.dispose();
    }
  });

  it.each([
    ["Folder/image.png", false],
    ["Folder/note.md", true],
  ])(
    "retains encrypted bytes only for auto-merge text files (%s)",
    async (path, shouldRetainEncryptedBytes) => {
      const store = createTestSyncStore();
      const bytes = encodeUtf8("file body");
      const hash = await hashBytes(bytes);
      const blobId = `blob-${path}`;
      const mutation: PendingMutationRow = {
        mutationId: `mutation-${path}`,
        entryId: `entry-${path}`,
        op: "upsert",
        baseRevision: 0,
        blobId,
        hash,
        encryptedMetadata: await encryptMutationMetadata({
          entryId: `entry-${path}`,
          baseRevision: 0,
          op: "upsert",
          blobId,
          path,
          hash,
        }),
        createdAt: 1,
      };
      let uploadedBytes: Uint8Array | null = null;
      const syncCryptoContext = createSyncCryptoContext(TEST_VAULT_KEY);
      onTestFinished(() => syncCryptoContext.dispose());
      const preparer = new PushMutationPreparer({
        contentRuntime: createTestContentRuntime(),
        syncCryptoContext,
        fileReader: {
          async readBytes(readPath) {
            expect(readPath).toBe(path);
            return bytes;
          },
        },
        blobClient: {
          async uploadBlob(
            _vaultId,
            _blobId,
            encryptedBytes,
          ) {
            uploadedBytes = encryptedBytes;
          },
        },
        remotelyStagedBlobIds: new Set<string>(),
      });

      const prepared = await preparer.prepareMutationForCommit(
        store,
        createToken(),
        mutation,
        0,
      );

      if (prepared.kind !== "ready") {
        throw new Error("expected a prepared mutation");
      }
      expect(uploadedBytes).toBeInstanceOf(Uint8Array);
      const upload = prepared.upload;
      if (!upload) throw new Error("expected a staged upload");
      const base = upload.mergeBase(mutation.entryId, 123);
      expect(base?.encryptedBytes ?? null).toBe(shouldRetainEncryptedBytes ? uploadedBytes : null);
      upload.release();
      expect(upload.mergeBase(mutation.entryId, 124)).toBeNull();

      await store.close();
    },
  );
});

describe("PushMutationPreparer retries", () => {
  it("releases a failed transfer, retries the same revision and holds its budget until commit", async () => {
    const fixture = await createRetryFixture("image.png");
    try {
      fixture.upload.mockRejectedValueOnce(new Error("connection lost"));
      await expect(fixture.prepare()).rejects.toThrow("connection lost");
      expect(fixture.budget.bytesInFlight).toBe(0);

      const retry = await fixture.prepare();
      if (retry.kind !== "ready") throw new Error("expected a committable retry");
      expect(fixture.upload).toHaveBeenCalledTimes(2);
      expect(retry.commitPayload).toEqual({
        mutationId: "mutation", entryId: "entry", baseRevision: 0, op: "upsert",
        blobId: "blob", encryptedMetadata: fixture.mutation.encryptedMetadata,
      });
      expect(fixture.budget.bytesInFlight).toBeGreaterThan(0);
      retry.upload?.release();
      expect(fixture.budget.bytesInFlight).toBe(0);
    } finally {
      await fixture.dispose();
    }
  });

  it("bounds cached ciphertext and isolates vaults and metadata", async () => {
    const fixture = await createRetryFixture("note.md");
    try {
      const bytes = await fixture.crypto.encryptBlob(encodeUtf8("original"), { blobId: "blob" });
      const cache = new PushBlobRetryCache(fixture.contentRuntime, bytes.byteLength);
      const mutation = fixture.mutation;
      cache.put(mutation, "vault", bytes);
      expect(cache.get(mutation, "vault")).toEqual(bytes);
      expect(cache.get(mutation, "other-vault")).toBeNull();
      expect(cache.get({ ...mutation, encryptedMetadata: "different" }, "vault")).toBeNull();
      const other = { ...mutation, blobId: "other-blob" };
      cache.put(other, "vault", bytes);
      expect(cache.get(mutation, "vault")).toBeNull();
      expect(cache.get(other, "vault")).toEqual(bytes);
      cache.delete(other.blobId);
      expect(cache.get(other, "vault")).toBeNull();
      cache.put(mutation, "vault", new Uint8Array(bytes.byteLength + 1));
      expect(cache.get(mutation, "vault")).toBeNull();
      cache.put(mutation, "vault", bytes);
      expect(cache.get(mutation, "vault")).toEqual(bytes);
    } finally {
      await fixture.dispose();
    }
  });

  it.each(["note.md", "image.png"])(
    "reuses staged %s without encryption but still detects changed contents",
    async (path) => {
      const fixture = await createRetryFixture(path);
      try {
        const first = await fixture.prepare();
        const retry = await fixture.prepare();
        expect(fixture.encrypt).toHaveBeenCalledTimes(1);
        expect(fixture.upload).toHaveBeenCalledTimes(1);
        if (first.kind !== "ready" || retry.kind !== "ready") {
          throw new Error("expected prepared mutations");
        }
        const base = retry.upload?.mergeBase("entry", 1);
        if (path.endsWith(".md")) {
          if (!base) throw new Error("expected a merge base");
          expect(base).toEqual(first.upload?.mergeBase("entry", 1));
          expect(await fixture.crypto.decryptBlob(base.encryptedBytes, {
            blobId: fixture.mutation.blobId!,
          })).toEqual(encodeUtf8("original"));
        } else {
          expect(base).toBeNull();
        }
        first.upload?.release();
        retry.upload?.release();
        fixture.changeContents(encodeUtf8("edited while commit was pending"));
        expect(await fixture.prepare()).toEqual({ kind: "retry" });
        expect(fixture.upload).toHaveBeenCalledTimes(1);
        const pending = await fixture.store.getDirtyEntryMutation(fixture.mutation.entryId);
        expect(pending?.hash).toBe(await hashBytes(encodeUtf8("edited while commit was pending")));
        expect(pending?.mutationId).not.toBe(fixture.mutation.mutationId);
      } finally {
        await fixture.dispose();
      }
    },
  );

  it("regenerates a Markdown merge base when the retry cache cannot retain it", async () => {
    const fixture = await createRetryFixture("note.md", 0);
    try {
      const first = await fixture.prepare();
      if (first.kind === "ready") first.upload?.release();
      const retry = await fixture.prepare();
      expect(fixture.upload).toHaveBeenCalledTimes(1);
      expect(fixture.encrypt).toHaveBeenCalledTimes(2);
      if (retry.kind !== "ready") throw new Error("expected a prepared mutation");
      const base = retry.upload?.mergeBase("entry", 1);
      if (!base) {
        throw new Error("expected a merge base");
      }
      expect(await fixture.crypto.decryptBlob(base.encryptedBytes, {
        blobId: fixture.mutation.blobId!,
      })).toEqual(encodeUtf8("original"));
      retry.upload?.release();
    } finally {
      await fixture.dispose();
    }
  });

  it("records the new file length locally and the stored length on a blocked replacement", async () => {
    const fixture = await createRetryFixture("note.md");
    try {
      const edited = encodeUtf8("수정된 노트");
      fixture.changeContents(edited);
      const storedBytes = encryptedSyncBlobSize(edited.byteLength);
      const limit = storedBytes - 1;
      expect(await fixture.prepare(limit)).toMatchObject({ kind: "blocked", reason: "file_too_large" });
      expect(await fixture.store.getLocalStateById(fixture.mutation.entryId)).toMatchObject({
        localSize: edited.byteLength, hash: await hashBytes(edited),
      });
      expect(await fixture.store.getDirtyEntryMutation(fixture.mutation.entryId)).toMatchObject({
        blockedEncryptedSizeBytes: storedBytes, blockedMaxFileSizeBytes: limit,
      });
      expect(fixture.budget.bytesInFlight).toBe(0);
      expect(fixture.upload).not.toHaveBeenCalled();
    } finally {
      await fixture.dispose();
    }
  });

  it("enforces the encrypted size boundary before encryption, including staged retries", async () => {
    const fixture = await createRetryFixture("image.png");
    try {
      const actual = await fixture.crypto.encryptBlob(encodeUtf8("original"), {
        blobId: fixture.mutation.blobId!,
      });
      expect(encryptedSyncBlobSize(encodeUtf8("original").byteLength)).toBe(actual.byteLength);
      fixture.encrypt.mockClear();
      expect(await fixture.prepare(actual.byteLength - 1)).toMatchObject({
        kind: "blocked", reason: "file_too_large",
      });
      expect(fixture.encrypt).not.toHaveBeenCalled();
      expect(fixture.upload).not.toHaveBeenCalled();
      expect(await fixture.prepare(actual.byteLength)).toMatchObject({ kind: "ready" });
      expect(await fixture.prepare(actual.byteLength - 1)).toMatchObject({
        kind: "blocked", reason: "file_too_large",
      });
      expect(fixture.upload).toHaveBeenCalledTimes(1);
    } finally {
      await fixture.dispose();
    }
  });
});

async function createRetryFixture(path: string, cacheMaxBytes?: number) {
  const store = createTestSyncStore();
  const crypto = createSyncCryptoContext(TEST_VAULT_KEY);
  const budget = new BytesInFlightBudget();
  const contentRuntime = new SyncContentRuntime({ byteBudget: budget });
  const blobRetryCache = new PushBlobRetryCache(contentRuntime, cacheMaxBytes);
  let bytes = encodeUtf8("original");
  const hash = await hashBytes(bytes);
  const mutation: PendingMutationRow = {
    mutationId: "mutation", entryId: "entry", op: "upsert", baseRevision: 0,
    blobId: "blob", hash, createdAt: 1,
    encryptedMetadata: await encryptMutationMetadata({
      entryId: "entry", baseRevision: 0, op: "upsert", blobId: "blob", path, hash,
    }),
  };
  await store.markEntryDirty(mutation);
  const encrypt = vi.spyOn(crypto, "encryptBlob");
  const upload = vi.fn(async () => {});
  const preparer = new PushMutationPreparer({
    syncCryptoContext: crypto,
    contentRuntime,
    fileReader: { readBytes: async () => bytes },
    blobClient: { uploadBlob: upload },
    remotelyStagedBlobIds: new Set(), blobRetryCache,
  });
  return {
    store, crypto, mutation, encrypt, upload, contentRuntime, budget,
    changeContents: (updated: Uint8Array) => { bytes = updated; },
    prepare: (maxBytes = 0) => preparer.prepareMutationForCommit(store, createToken(), mutation, maxBytes),
    dispose: async () => {
      crypto.dispose();
      await contentRuntime.dispose();
      await store.close();
    },
  };
}
