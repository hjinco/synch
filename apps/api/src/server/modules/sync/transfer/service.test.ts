import { testId } from "../../../../../test/helpers/uuid";
import { describe, expect, it, vi } from "vitest";
import type { BlobObjectStorage } from "./contracts";

import { BlobTransferApplicationError } from "./errors";
import { BlobTransferService } from "./service";

const objectKeyBuilder = {
  blobObjectKey: (vaultId: string, blobId: string) => `${vaultId}/${blobId}`,
};

function body(text: string): ReadableStream<Uint8Array> {
  return new Blob([text]).stream();
}

function storage(overrides: Partial<Pick<BlobObjectStorage, "upload" | "download">> = {}) {
  return {
    upload: vi.fn(async () => ({ size: 3, sizeMismatch: false })),
    download: vi.fn(async () => body("blob")),
    delete: vi.fn(async () => {}),
    ...overrides,
  };
}

describe("blob transfer use cases", () => {
  it("stages, uploads, and returns the blob id", async () => {
    const blobStorage = storage();
    const stager = {
      canReadBlob: vi.fn(),
      stageBlob: vi.fn(async () => {}),
      abortStagedBlob: vi.fn(async () => {}),
    };
    const verifier = { verifySyncToken: vi.fn(async () => undefined) };
    const useCase = new BlobTransferService(verifier, stager, blobStorage, objectKeyBuilder);

    await expect(
      useCase.uploadBlob({
        vaultId: testId("vault-1"),
        blobId: testId("blob-1"),
        declaredSizeBytes: 3,
        token: "token",
        body: body("abc"),
      }),
    ).resolves.toEqual({ ok: true, blobId: testId("blob-1") });
    expect(verifier.verifySyncToken).toHaveBeenCalledWith("token", testId("vault-1"));
    expect(stager.stageBlob).toHaveBeenCalledWith({
      vaultId: testId("vault-1"),
      blobId: testId("blob-1"),
      sizeBytes: 3,
      token: "token",
    });
    expect(blobStorage.upload).toHaveBeenCalledWith(
      `${testId("vault-1")}/${testId("blob-1")}`,
      expect.anything(),
      3,
    );
  });

  it("leaves partial object cleanup to storage before aborting a size mismatch", async () => {
    const blobStorage = storage({
      upload: vi.fn(async () => ({ size: 2, sizeMismatch: true })),
    });
    const stager = {
      canReadBlob: vi.fn(),
      stageBlob: vi.fn(async () => {}),
      abortStagedBlob: vi.fn(async () => {}),
    };
    const verifier = { verifySyncToken: vi.fn(async () => undefined) };
    const useCase = new BlobTransferService(verifier, stager, blobStorage, objectKeyBuilder);

    await expect(
      useCase.uploadBlob({
        vaultId: testId("vault-1"),
        blobId: testId("blob-1"),
        declaredSizeBytes: 3,
        token: "token",
        body: body("abc"),
      }),
    ).rejects.toMatchObject({ code: "size_mismatch" });
    expect(blobStorage.delete).not.toHaveBeenCalled();
    expect(stager.abortStagedBlob).toHaveBeenCalledTimes(1);
  });

  it("aborts a staged blob when storage upload fails", async () => {
    const uploadError = new Error("storage unavailable");
    const blobStorage = storage({
      upload: vi.fn(async () => {
        throw uploadError;
      }),
    });
    const stager = {
      canReadBlob: vi.fn(),
      stageBlob: vi.fn(async () => {}),
      abortStagedBlob: vi.fn(async () => {}),
    };
    const verifier = { verifySyncToken: vi.fn(async () => undefined) };
    const useCase = new BlobTransferService(verifier, stager, blobStorage, objectKeyBuilder);

    await expect(
      useCase.uploadBlob({
        vaultId: testId("vault-1"),
        blobId: testId("blob-1"),
        declaredSizeBytes: 3,
        token: "token",
        body: body("abc"),
      }),
    ).rejects.toBe(uploadError);
    expect(stager.abortStagedBlob).toHaveBeenCalledTimes(1);
  });

  it("preserves the upload error when staged cleanup also fails", async () => {
    const error = new Error("connection aborted");
    const useCase = new BlobTransferService(
      { verifySyncToken: vi.fn(async () => undefined) },
      {
        canReadBlob: vi.fn(),
        stageBlob: vi.fn(async () => {}),
        abortStagedBlob: vi.fn(async () => {
          throw new Error("expired token");
        }),
      },
      storage({
        upload: vi.fn(async () => {
          throw error;
        }),
      }),
      objectKeyBuilder,
    );
    await expect(
      useCase.uploadBlob({
        vaultId: testId("v"),
        blobId: testId("b"),
        declaredSizeBytes: 3,
        token: "t",
        body: body("abc"),
      }),
    ).rejects.toBe(error);
  });

  it("verifies before touching storage and rejects unsafe ids", async () => {
    const blobStorage = storage();
    const stager = { stageBlob: vi.fn(), abortStagedBlob: vi.fn(), canReadBlob: vi.fn() };
    const verifier = { verifySyncToken: vi.fn() };
    const useCase = new BlobTransferService(verifier, stager, blobStorage, objectKeyBuilder);

    await expect(
      useCase.uploadBlob({
        vaultId: `${testId("vault-1")}/${testId("other")}`,
        blobId: testId("blob-1"),
        declaredSizeBytes: 3,
        token: "token",
        body: body("abc"),
      }),
    ).rejects.toBeInstanceOf(BlobTransferApplicationError);
    expect(verifier.verifySyncToken).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "checks blob visibility after authentication before opening storage (visible=%s)",
    async (visible) => {
      const blobStorage = storage();
      const verifier = { verifySyncToken: vi.fn(async () => undefined) };
      const canReadBlob = vi.fn(async () => visible);
      const useCase = new BlobTransferService(
        verifier,
        { stageBlob: vi.fn(), abortStagedBlob: vi.fn(), canReadBlob },
        blobStorage,
        objectKeyBuilder,
      );
      const stream = await useCase.downloadBlob({
        vaultId: testId("vault-1"),
        blobId: testId("blob-1"),
        token: "token",
      });
      expect(verifier.verifySyncToken).toHaveBeenCalledBefore(canReadBlob);
      expect(canReadBlob).toHaveBeenCalledWith({
        vaultId: testId("vault-1"),
        blobId: testId("blob-1"),
        token: "token",
      });
      if (visible) {
        expect(stream).toBeInstanceOf(ReadableStream);
        expect(blobStorage.download).toHaveBeenCalledWith(
          `${testId("vault-1")}/${testId("blob-1")}`,
        );
      } else {
        expect(stream).toBeNull();
        expect(blobStorage.download).not.toHaveBeenCalled();
      }
    },
  );
});
