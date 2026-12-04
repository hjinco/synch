import { describe, expect, it } from "vitest";
import { TEST_VAULT_KEY } from "../../test-support/fixtures/sync";
import { FILE_CHUNK_BYTES } from "../content/native-files";
import { encryptSyncBlob } from "../crypto/crypto";
import { checkStoredLimit, downloadSizes, fileSizes, uploadWorkingBytes } from "./sizes";

describe("v2 file, storage and memory accounting", () => {
  it.each([0, 1, 64])("matches the wire length for %i plaintext bytes", async plaintextBytes => {
    const wire = await encryptSyncBlob(TEST_VAULT_KEY, new Uint8Array(plaintextBytes), { blobId: "fixture" });
    const sizes = fileSizes(plaintextBytes);
    expect(sizes).toEqual({ plaintextBytes, storedBytes: wire.byteLength });
    expect(downloadSizes(wire.byteLength)).toEqual({
      storedBytes: wire.byteLength, plaintextBytesHint: plaintextBytes, workingBytes: 3 * wire.byteLength,
    });
    expect(checkStoredLimit(sizes, wire.byteLength - 1)).toEqual({ kind: "tooLarge", storedBytes: wire.byteLength });
    expect(checkStoredLimit(sizes, wire.byteLength)).toBeNull();
    expect(checkStoredLimit(sizes, 0)).toBeNull();
  });

  it("changes only working memory when switching readers, including above 4 GiB", () => {
    const sizes = fileSizes(2 ** 32 + 17);
    expect(sizes.storedBytes).toBe(2 ** 32 + 50);
    expect(uploadWorkingBytes(sizes, "whole")).toBe(sizes.plaintextBytes + 3 * sizes.storedBytes);
    expect(uploadWorkingBytes(sizes, "chunks")).toBe(2 * sizes.storedBytes + 2 * FILE_CHUNK_BYTES);
    expect(checkStoredLimit(sizes, sizes.storedBytes)).toBeNull();
  });
});
