import { describe, expect, it, vi } from "vitest";

import { R2BlobObjectStorage } from "./r2-object-storage";

describe("R2BlobObjectStorage", () => {
  it("only treats R2 BadDigest as definitive checksum rejection", async () => {
    const put = vi.fn();
    const storage = new R2BlobObjectStorage({ put } as unknown as R2Bucket);
    const send = () => storage.putCiphertext("key", new Uint8Array(48), new Uint8Array(32));
    put.mockRejectedValueOnce(new Error("put: checksum mismatch (10037)"));
    await expect(send()).resolves.toBe("checksum_mismatch");
    for (const message of [
      "put: internal error (10001)",
      "lost reply",
      "put: (10037) network failure",
    ]) {
      const error = new Error(message);
      put.mockRejectedValueOnce(error);
      await expect(send()).rejects.toBe(error);
    }
    put.mockResolvedValueOnce({ key: "key", size: 48, checksums: {} });
    await expect(send()).resolves.toBe("verify");
  });

  it("deletes all objects under a prefix in R2 list batches", async () => {
    const bucket = {
      list: vi
        .fn()
        .mockResolvedValueOnce({
          objects: [{ key: "vault-1/blob-a" }, { key: "vault-1/blob-b" }],
          truncated: true,
          cursor: "next-page",
        })
        .mockResolvedValueOnce({
          objects: [{ key: "vault-1/blob-c" }],
          truncated: false,
        }),
      delete: vi.fn(async () => {}),
    };
    const storage = new R2BlobObjectStorage(bucket as unknown as R2Bucket);

    await storage.deleteByPrefix("vault-1/");
    expect(bucket.list).toHaveBeenNthCalledWith(1, {
      prefix: "vault-1/",
      cursor: undefined,
      limit: 1000,
    });
    expect(bucket.list).toHaveBeenNthCalledWith(2, {
      prefix: "vault-1/",
      cursor: "next-page",
      limit: 1000,
    });
    expect(bucket.delete).toHaveBeenNthCalledWith(1, ["vault-1/blob-a", "vault-1/blob-b"]);
    expect(bucket.delete).toHaveBeenNthCalledWith(2, ["vault-1/blob-c"]);
  });

  it("deletes keys in R2 batches of 1000", async () => {
    const bucket = {
      delete: vi.fn(async () => {}),
    };
    const storage = new R2BlobObjectStorage(bucket as unknown as R2Bucket);
    const keys = Array.from({ length: 1001 }, (_, index) => `vault-1/blob-${index}`);

    await storage.deleteMany(keys);

    expect(bucket.delete).toHaveBeenNthCalledWith(1, keys.slice(0, 1000));
    expect(bucket.delete).toHaveBeenNthCalledWith(2, keys.slice(1000));
  });

  it("keeps earlier R2 chunks when a later batch fails", async () => {
    const bucket = {
      delete: vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error("r2 unavailable")),
    };
    const storage = new R2BlobObjectStorage(bucket as unknown as R2Bucket);
    const keys = Array.from({ length: 1001 }, (_, index) => `vault-1/blob-${index}`);

    await expect(storage.deleteMany(keys)).resolves.toEqual({
      failedKeys: keys.slice(1000),
    });
  });
});
