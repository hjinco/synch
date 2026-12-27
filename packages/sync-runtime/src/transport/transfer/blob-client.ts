import type { AuthorizedRequests } from "@synch/sync-transport/access";
import { createApiRequestError, type HttpResponseLike } from "@synch/sync-transport/http";
import { toArrayBuffer } from "@synch/vault-crypto";
import type { SyncDiagnosticFileDirection } from "../../diagnostics/types";
import { blobError, blobPath } from "../../wasm/bindings.js";

function successful(status: number) {
  return Number.isInteger(status) && status >= 200 && status < 300;
}

const CONTROL_LIMIT = 128 * 1024;

interface TransferRequest {
  method: "GET" | "PUT" | "POST" | "DELETE";
  path: string;
  headers: Record<string, string>;
  json?: string;
  downloadLimit?: number;
}

/** Authenticated HTTP only. Rust admits requests and handles duplicate uploads. */
export class SyncBlobClient {
  constructor(private readonly requestClient: AuthorizedRequests) {}

  async transferV3(input: TransferRequest, ciphertext: Uint8Array | undefined, beforeRequest: () => void) {
    const { method, path, headers, json, downloadLimit } = input;
    const body = ciphertext ? toArrayBuffer(ciphertext) : json;
    const response = await this.requestClient.request({ method, path, headers, body, beforeRequest });
    const { status } = response;
    if (status === 204) return { status };
    const buffer = response.arrayBuffer;
    const ok = successful(status);
    if (!ok || downloadLimit === undefined) {
      // Obsidian parses JSON lazily, including error responses to binary GETs.
      if (buffer && buffer.byteLength > CONTROL_LIMIT) throw new Error("Transfer response exceeds its bound");
      const payload = response.json;
      if (!ok) throw createApiRequestError({ status, json: payload }, `Sync transfer failed (HTTP ${status})`);
      return { status, json: payload };
    }
    if (!(buffer instanceof ArrayBuffer) || buffer.byteLength > downloadLimit) {
      throw new Error("Invalid transfer download body");
    }
    return { status, bytes: new Uint8Array(buffer) };
  }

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

  async downloadBlob(vaultId: string, blobId: string, beforeRequest?: () => void, limit?: number): Promise<Uint8Array> {
    const response = await this.requestClient.request({ beforeRequest, path: blobPath(vaultId, blobId) });
    // Obsidian buffers the HTTP response. Check before constructing a
    // view, decoding error JSON or handing any bytes to the Wasm runtime.
    if (!successful(response.status)) throw transferError("download", response);
    const buffer = response.arrayBuffer;
    if (buffer && limit !== undefined && buffer.byteLength > limit) throw new Error("Rejected oversized blob download");
    if (!(buffer instanceof ArrayBuffer)) throw new Error("blob download response did not include an ArrayBuffer body");
    return new Uint8Array(buffer);
  }
}

function transferError(direction: SyncDiagnosticFileDirection, response: HttpResponseLike) {
  const { status, arrayBuffer } = response;
  const json = arrayBuffer && arrayBuffer.byteLength > CONTROL_LIMIT ? undefined : response.json;
  const fields = json && typeof json === "object" ? json : null;
  const error = fields && "error" in fields ? fields.error : undefined;
  const detail = fields && "message" in fields ? fields.message : undefined;
  const { code, message } = blobError(
    direction, String(status),
    typeof error === "string" ? error : undefined,
    typeof detail === "string" ? detail : undefined,
  );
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

export class SyncBlobDownloadError extends Error {
  constructor(readonly status: number, message: string, readonly code = "") {
    super(message);
    this.name = "SyncBlobDownloadError";
  }
}
