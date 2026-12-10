import { describe, expect, it } from "vitest";

import { createSyncCryptoContext } from "../test-support/crypto";

const TEST_VAULT_KEY = new Uint8Array(Array.from({ length: 32 }, (_, index) => index + 1));
const TEST_METADATA_CONTEXT = {
  entryId: "entry-1",
  revision: 1,
  op: "upsert" as const,
  blobId: "blob-1",
};
const TEST_BLOB_CONTEXT = {
  blobId: "blob-1",
};

describe("sync crypto", () => {
  it("reuses a vault-scoped crypto context across payload types", async () => {
    const context = createSyncCryptoContext(TEST_VAULT_KEY);
    const metadata = await context.encryptMetadata({
      path: "Folder/context.md",
      hash: "hash-context",
    }, TEST_METADATA_CONTEXT);
    const blob = await context.encryptBlob(
      new Uint8Array([7, 8, 9]),
      TEST_BLOB_CONTEXT,
    );

    await expect(context.decryptMetadata(metadata, TEST_METADATA_CONTEXT)).resolves.toEqual({
      path: "Folder/context.md",
      hash: "hash-context",
    });
    await expect(
      context.decryptBlob(blob, TEST_BLOB_CONTEXT),
    ).resolves.toEqual(new Uint8Array([7, 8, 9]));
  });

  it("rejects use after disposing a vault-scoped crypto context", async () => {
    const context = createSyncCryptoContext(TEST_VAULT_KEY);
    await context.encryptBlob(
      new Uint8Array([1]),
      TEST_BLOB_CONTEXT,
    );

    context.dispose();

    await expect(
      context.encryptBlob(new Uint8Array([2]), TEST_BLOB_CONTEXT),
    ).rejects.toMatchObject({ code: "disposed" });
  });
});
