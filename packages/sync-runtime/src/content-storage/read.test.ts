import { describe, expect, it, vi } from "vitest";
import { createTestContentRuntime } from "../test-support/fixtures/content-runtime";
import { TEST_VAULT_KEY } from "../test-support/fixtures/sync";
import { encryptTestBlob } from "../test-support/remote/blob-client";
import { encodeUtf8, hashBytes } from "../content/content";
import { downloadVerifiedContent, readVerifiedCiphertext } from "./read";

async function fixture() {
  const bytes = encodeUtf8("\uFEFF동기화\r\n");
  const ciphertext = await encryptTestBlob("blob", bytes);
  const downloadBlob = vi.fn(async () => ciphertext);
  const deps = {
    getRemoteVaultKey: () => TEST_VAULT_KEY,
    contentRuntime: createTestContentRuntime({
      hasher: {
        hash: hashBytes,
        async hashAndReturnBytes(input) {
          // Model the worker returning a different buffer and detaching the original.
          const returned = structuredClone(input, { transfer: [input.buffer] });
          return { bytes: returned, hash: await hashBytes(returned) };
        },
      },
    }),
    blobClient: { downloadBlob },
  };
  const request = {
    vaultId: "vault", blobId: "blob", expectedHash: await hashBytes(bytes),
    hashError: "wrong content", ciphertext: "discard" as const,
  };
  return { bytes, ciphertext, deps, request };
}

describe("verified content reads", () => {
  it.each(["journal", "discard"] as const)("returns worker-owned bytes with ciphertext policy %s", async target => {
    const { bytes, ciphertext, deps, request } = await fixture();
    const result = await downloadVerifiedContent(deps, { ...request, ciphertext: target });
    expect(result.bytes).toEqual(bytes);
    expect(result.mergeBase).toBeUndefined();
    expect(result.journalCiphertext).toBe(target === "journal" ? ciphertext : undefined);
  });

  it("returns only verified merge bases and leaves the journal empty", async () => {
    const { ciphertext, deps, request } = await fixture();
    const target = { mergeBaseFor: "entry" };
    await expect(downloadVerifiedContent(deps, {
      ...request, ciphertext: target, expectedHash: "wrong",
    })).rejects.toThrow(request.hashError);

    const result = await downloadVerifiedContent(deps, { ...request, ciphertext: target });
    expect(result.journalCiphertext).toBeUndefined();
    expect(result.mergeBase).toMatchObject({
      blobId: request.blobId, hash: request.expectedHash, role: "remote", refEntryId: "entry",
    });
    expect(result.mergeBase?.encryptedBytes).toBe(ciphertext);
  });

  it("verifies a journal without fetching its local ID", async () => {
    const { bytes, ciphertext, deps, request } = await fixture();
    expect(await readVerifiedCiphertext(deps, request, ciphertext)).toEqual(bytes);
    expect(deps.blobClient.downloadBlob).not.toHaveBeenCalled();
  });

  it("rejects authenticated bytes with the wrong expected hash for both sources", async () => {
    const { ciphertext, deps, request } = await fixture();
    const wrong = { ...request, expectedHash: await hashBytes(new Uint8Array()) };
    await expect(downloadVerifiedContent(deps, wrong)).rejects.toThrow(request.hashError);
    await expect(readVerifiedCiphertext(deps, wrong, ciphertext)).rejects.toThrow(request.hashError);
  });

  it("rejects a different blob identity before hashing", async () => {
    const { deps, request } = await fixture();
    const hash = vi.spyOn(deps.contentRuntime, "hashAndReturnBytes");
    await expect(downloadVerifiedContent(deps, { ...request, blobId: "other" })).rejects.toThrow();
    expect(hash).not.toHaveBeenCalled();
  });

  it("rechecks selection and the advertised length before decrypting", async () => {
    const { deps, request, ciphertext } = await fixture();
    const key = vi.spyOn(deps, "getRemoteVaultKey");
    const checkSelection = () => { throw new Error("selection changed"); };
    await expect(downloadVerifiedContent(deps, { ...request, checkSelection })).rejects.toThrow("selection changed");
    expect(deps.blobClient.downloadBlob).toHaveBeenCalledWith("vault", "blob", undefined, checkSelection);
    await expect(downloadVerifiedContent(deps, {
      ...request, sizeHint: { storedBytes: ciphertext.length + 1, error: "wrong length" },
    })).rejects.toThrow("wrong length");
    expect(key).not.toHaveBeenCalled();
  });
});
