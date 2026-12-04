import { describe, expect, it, vi } from "vitest";

import { createDeferred } from "../../../test-support/clock/deferred";
import * as crypto from "../../crypto/crypto";
import { createManifestItems } from "../manifest/decode";
import { parseSyncedEntryMetadata } from "../../content/content";

describe("parseSyncedEntryMetadata", () => {
  it("parses metadata with a hash", () => {
    expect(
      parseSyncedEntryMetadata(JSON.stringify({ path: "Folder/file.md", hash: "hash-1" })),
    ).toEqual({
      path: "Folder/file.md",
      hash: "hash-1",
    });
  });

  it("rejects metadata without a hash", () => {
    expect(() =>
      parseSyncedEntryMetadata(JSON.stringify({ path: "Folder/file.md" })),
    ).toThrow();
  });
});

it("drains metadata workers and reports the first failure in manifest order", async () => {
  const first = createDeferred<never>();
  const firstError = new Error("first entry");
  const laterError = new Error("later entry");
  const decrypt = vi.spyOn(crypto, "decryptSyncMetadata")
    .mockImplementationOnce(() => first.promise)
    .mockRejectedValue(laterError);
  try {
    const states = ["first", "second", "third"].map((entryId, updatedSeq) => ({
      entryId, updatedSeq, revision: 1, updatedAt: 0, deleted: false, blobId: entryId, encryptedMetadata: entryId,
    }));
    const decoding = createManifestItems({ getRemoteVaultKey: () => new Uint8Array(), prepareConcurrency: 2 }, states);
    const result = expect(decoding).rejects.toBe(firstError);
    expect(decrypt).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(decrypt).toHaveBeenCalledTimes(3));
    first.reject(firstError);
    await result;
  } finally {
    decrypt.mockRestore();
  }
});
