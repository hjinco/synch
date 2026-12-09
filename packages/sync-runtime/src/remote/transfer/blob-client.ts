import type { AuthorizedRequests } from "@synch/sync-transport/access";
import { extractErrorMessage, type HttpResponseLike } from "@synch/sync-transport/http";
import { toArrayBuffer } from "@synch/vault-crypto";
import { wasmRuntime } from "../../wasm";
import type { TransferLog } from "../../diagnostics/types";

function blobPath(vaultId: string, blobId: string): string {
  return `/v1/vaults/${encodeURIComponent(vaultId)}/blobs/${encodeURIComponent(blobId)}`;
}

export class SyncBlobClient {
  private readonly transfers = new (wasmRuntime().BlobTransfers)();

  constructor(private readonly requestClient: AuthorizedRequests) {}

  dispose(): Promise<void> {
    return this.transfers.dispose();
  }

  uploadBlob(
    vaultId: string,
    blobId: string,
    bytes: Uint8Array,
    transfer?: TransferLog,
    beforeRequest?: () => void,
  ): Promise<void> {
    const upload = async () => {
      const response = await this.requestClient.request({
        beforeRequest,
        path: blobPath(vaultId, blobId),
        method: "PUT",
        body: toArrayBuffer(bytes),
        headers: {
          "x-blob-size": String(bytes.byteLength),
        },
      });
      const transferred = wasmRuntime().uploadedBytes(response.status, bytes.byteLength);
      if (transferred === undefined) {
        throw new SyncBlobUploadError(
          response.status,
          extractErrorCode(response.json),
          extractErrorMessage(response.json) || `blob upload failed with status ${response.status}`,
        );
      }
      return transferred;
    };
    return this.transfers.upload(transfer ? () => transfer.run("upload", upload) : upload);
  }

  downloadBlob(
    vaultId: string,
    blobId: string,
    transfer?: TransferLog,
    beforeRequest?: () => void,
  ): Promise<Uint8Array> {
    const download = async () => {
      const response = await this.requestClient.request({
        beforeRequest,
        path: blobPath(vaultId, blobId),
      });
      return this.readDownloadResponse(response);
    };
    return this.transfers.download(transfer ? () => transfer.run("download", download) : download);
  }

  private readDownloadResponse(response: HttpResponseLike): Uint8Array {
    if (!wasmRuntime().downloadSucceeded(response.status)) {
      const message = extractErrorMessage(response.json);
      throw new SyncBlobDownloadError(
        response.status,
        message || `blob download failed with status ${response.status}`,
        extractErrorCode(response.json),
      );
    }

    const buffer = response.arrayBuffer;
    if (buffer instanceof ArrayBuffer) {
      return new Uint8Array(buffer);
    }

    throw new Error("blob download response did not include an ArrayBuffer body");
  }
}

export class SyncBlobUploadError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "SyncBlobUploadError";
  }
}

function extractErrorCode(value: unknown): string {
  if (!value || typeof value !== "object") {
    return "";
  }

  const record = value as Record<string, unknown>;
  return typeof record.error === "string" ? record.error.trim() : "";
}

export class SyncBlobDownloadError extends Error {
  constructor(readonly status: number, message: string, readonly code = "") {
    super(message);
    this.name = "SyncBlobDownloadError";
  }
}
