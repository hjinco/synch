import type { AuthorizedRequests } from "@synch/sync-transport/access";
import { extractErrorMessage, type HttpResponseLike } from "@synch/sync-transport/http";
import { toArrayBuffer } from "@synch/vault-crypto";
import { wasmRuntime } from "../../wasm";
import type { TransferLog } from "../../diagnostics/types";

function blobPath(vaultId: string, blobId: string): string {
  return `/v1/vaults/${encodeURIComponent(vaultId)}/blobs/${encodeURIComponent(blobId)}`;
}

export class SyncBlobClient {
  private readonly transfers = new (wasmRuntime().BlobTransfers)(transferError);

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
    return this.transfers.upload(bytes.byteLength, () => this.requestClient.request({
      beforeRequest,
      path: blobPath(vaultId, blobId),
      method: "PUT",
      body: toArrayBuffer(bytes),
      headers: { "x-blob-size": String(bytes.byteLength) },
    }), transfer);
  }

  downloadBlob(
    vaultId: string,
    blobId: string,
    transfer?: TransferLog,
    beforeRequest?: () => void,
  ): Promise<Uint8Array> {
    return this.transfers.download(() => this.requestClient.request({
      beforeRequest,
      path: blobPath(vaultId, blobId),
    }), transfer);
  }
}

function transferError(direction: "upload" | "download", { status, json }: HttpResponseLike) {
  const code = extractErrorCode(json);
  const message = extractErrorMessage(json) || `blob ${direction} failed with status ${status}`;
  return direction === "upload"
    ? new SyncBlobUploadError(status, code, message)
    : new SyncBlobDownloadError(status, message, code);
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
