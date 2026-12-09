import type { AuthorizedRequests } from "@synch/sync-transport/access";
import { extractErrorMessage, type HttpResponseLike } from "@synch/sync-transport/http";
import { toArrayBuffer } from "@synch/vault-crypto";

function blobPath(vaultId: string, blobId: string): string {
  return `/v1/vaults/${encodeURIComponent(vaultId)}/blobs/${encodeURIComponent(blobId)}`;
}

function successful(status: number) {
  return Number.isInteger(status) && status >= 200 && status < 300;
}

/** Authenticated HTTP only. Rust admits requests and handles duplicate uploads. */
export class SyncBlobClient {
  constructor(private readonly requestClient: AuthorizedRequests) {}

  async uploadBlob(vaultId: string, blobId: string, bytes: Uint8Array, beforeRequest?: () => void): Promise<void> {
    const response = await this.requestClient.request({
      beforeRequest,
      path: blobPath(vaultId, blobId),
      method: "PUT",
      body: toArrayBuffer(bytes),
      headers: { "x-blob-size": String(bytes.byteLength) },
    });
    if (!successful(response.status)) throw transferError("upload", response);
  }

  async downloadBlob(vaultId: string, blobId: string, beforeRequest?: () => void): Promise<Uint8Array> {
    const response = await this.requestClient.request({ beforeRequest, path: blobPath(vaultId, blobId) });
    if (!successful(response.status)) throw transferError("download", response);
    const buffer = response.arrayBuffer;
    if (!(buffer instanceof ArrayBuffer)) throw new Error("blob download response did not include an ArrayBuffer body");
    return new Uint8Array(buffer);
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
