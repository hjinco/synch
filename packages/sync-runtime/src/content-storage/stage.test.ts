import { expect, it, onTestFinished, vi } from "vitest";
import { encodeUtf8, hashBytes } from "../content/content";
import { BytesInFlightBudget } from "../content/bytes-in-flight";
import { createSyncCryptoContext, encryptedSyncBlobSize } from "../crypto/crypto";
import { createTestContentRuntime } from "../test-support/fixtures/content-runtime";
import { TEST_VAULT_KEY } from "../test-support/fixtures/sync";
import { reserveContentUpload } from "./stage";
import { PushBlobRetryCache } from "./retry-cache";

async function fixture(retainCiphertext: boolean, cacheLimit?: number) {
  const crypto = createSyncCryptoContext(TEST_VAULT_KEY);
  onTestFinished(() => crypto.dispose());
  const budget = new BytesInFlightBudget();
  const contentRuntime = createTestContentRuntime({ byteBudget: budget });
  const cache = new PushBlobRetryCache(contentRuntime, cacheLimit);
  const encrypt = vi.spyOn(crypto, "encryptBlob");
  const upload = vi.fn(async (_vault: string, _id: string, _bytes: Uint8Array) => {});
  const remotelyStagedBlobIds = new Set<string>();
  let bytes = encodeUtf8("original");
  const request = {
    vaultId: "vault", blobId: "blob", encryptedMetadata: "metadata", path: "note.md",
    expectedHash: await hashBytes(bytes), retainCiphertext, reuseBase: false,
  };
  function reserve(maxStoredBytes: number) {
    return reserveContentUpload({
      syncCryptoContext: crypto, contentRuntime, fileReader: { readBytes: async () => bytes },
      blobClient: { uploadBlob: upload }, remotelyStagedBlobIds, blobRetryCache: cache,
    }, { ...request, plaintextBytes: bytes.length, maxStoredBytes });
  }
  async function stage(maxStoredBytes = 0) {
    const reservation = await reserve(maxStoredBytes);
    try {
      return await reservation.stage();
    } finally {
      reservation.release();
    }
  }
  return { crypto, budget, cache, encrypt, upload, request, stage, edit() { bytes = encodeUtf8("edited"); },
    async staged() {
      const reservation = await reserve(0);
      onTestFinished(() => reservation.release());
      const result = await reservation.stage();
      if (result.kind !== "staged") throw new Error("Expected staged content");
      return result;
    },
  };
}

it.each([true, false])("retains merge bytes only when requested and verifies edits on retry (%s)", async retain => {
  const f = await fixture(retain);
  const first = await f.staged();
  const retry = await f.staged();
  expect(f.encrypt).toHaveBeenCalledOnce();
  expect(f.upload).toHaveBeenCalledOnce();
  expect(first.mergeBase("entry", 1)?.encryptedBytes ?? null).toBe(retain ? f.upload.mock.calls[0][2] : null);
  expect(retry.mergeBase("entry", 1)).toEqual(first.mergeBase("entry", 1));
  first.release();
  retry.release();
  expect(first.mergeBase("entry", 2)).toBeNull();
  f.edit();
  expect(await f.stage()).toMatchObject({ kind: "changed", hash: await hashBytes(encodeUtf8("edited")) });
  expect(f.upload).toHaveBeenCalledOnce();
});

it("regenerates a decryptable merge base after cache eviction without uploading again", async () => {
  const f = await fixture(true, 0);
  (await f.staged()).release();
  const retry = await f.staged();
  try {
    expect(f.upload).toHaveBeenCalledOnce();
    expect(f.encrypt).toHaveBeenCalledTimes(2);
    const base = retry.mergeBase("entry", 1);
    if (!base) throw new Error("Missing merge base");
    expect(await f.crypto.decryptBlob(base.encryptedBytes, { blobId: "blob" })).toEqual(encodeUtf8("original"));
  } finally { retry.release(); }
});

it("checks the encrypted size boundary before encryption and again on staged retries", async () => {
  const f = await fixture(false);
  const size = encryptedSyncBlobSize(encodeUtf8("original").length);
  expect(await f.stage(size - 1)).toEqual({ kind: "tooLarge", storedBytes: size });
  expect(f.encrypt).not.toHaveBeenCalled();
  expect(await f.stage(size)).toMatchObject({ kind: "staged" });
  expect(f.upload.mock.calls[0][2].length).toBe(size);
  expect(await f.stage(size - 1)).toEqual({ kind: "tooLarge", storedBytes: size });
  expect(f.upload).toHaveBeenCalledOnce();
});

it("isolates cached ciphertext by vault and authenticated metadata and evicts to the byte limit", async () => {
  const { cache, request } = await fixture(true, 1);
  const bytes = new Uint8Array([1]);
  cache.put(request, "vault", bytes);
  expect(cache.get(request, "other")).toBeNull();
  expect(cache.get({ ...request, encryptedMetadata: "changed" }, "vault")).toBeNull();
  const other = { ...request, blobId: "other" };
  cache.put(other, "vault", bytes);
  expect(cache.get(request, "vault")).toBeNull();
  expect(cache.get(other, "vault")).toBe(bytes);
  cache.delete(other.blobId);
  expect(cache.get(other, "vault")).toBeNull();
  cache.put(request, "vault", new Uint8Array(2));
  expect(cache.get(request, "vault")).toBeNull();
});

it("releases failed upload reservations and holds the retry until release", async () => {
  const f = await fixture(false);
  f.upload.mockRejectedValueOnce(new Error("connection lost"));
  await expect(f.stage()).rejects.toThrow("connection lost");
  expect(f.budget.bytesInFlight).toBe(0);
  const retry = await f.staged();
  expect(f.upload).toHaveBeenCalledTimes(2);
  expect(f.budget.bytesInFlight).toBeGreaterThan(0);
  retry.release();
  expect(f.budget.bytesInFlight).toBe(0);
});
