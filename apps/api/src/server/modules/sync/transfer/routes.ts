import { Hono } from "hono";
import { blobParams } from "../../../platform/http/vault-params";

import { parseBearerToken } from "../access/token";
import type { DownloadBlob, UploadBlob } from "./contracts";
import { BLOB_SIZE_HEADER, parseBlobSizeHeader } from "../../../platform/http/blob-size";

export function registerBlobTransferRoutes(
  app: Hono,
  deps: { uploadBlob: UploadBlob; downloadBlob: DownloadBlob },
): void {
  /**
   * @deprecated Use the v3 transfer API for new uploads.
   * Remove this v2 PUT route after the v3 write cutover.
   */
  app.put("/v1/vaults/:vaultId/blobs/:blobId", blobParams, async (c) => {
    const request = c.req.raw;
    const { vaultId, blobId } = c.req.valid("param");
    if (!request.body) {
      return c.json({ error: "bad_request", message: "blob upload requires a request body" }, 400);
    }
    const declaredSizeBytes = parseBlobSizeHeader(request.headers.get(BLOB_SIZE_HEADER));
    if (declaredSizeBytes === null) {
      return c.json(
        {
          error: "bad_request",
          message: `blob upload requires a valid ${BLOB_SIZE_HEADER} header`,
        },
        400,
      );
    }
    const startedAt = Date.now();
    let receivedSizeBytes = 0;
    const body = request.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          receivedSizeBytes += chunk.byteLength;
          controller.enqueue(chunk);
        },
      }),
    );
    try {
      return c.json(
        await deps.uploadBlob.uploadBlob({
          vaultId,
          blobId,
          declaredSizeBytes,
          token: parseBearerToken(request.headers.get("authorization")),
          body,
        }),
        201,
      );
    } catch (error) {
      console.warn("[blob-transfer] upload failed", {
        vaultId,
        blobId,
        declaredSizeBytes,
        receivedSizeBytes,
        durationMs: Date.now() - startedAt,
      });
      throw error;
    } finally {
      // Pre-storage rejection (auth, quota, staging) must also stop reading.
      if (!body.locked) await body.cancel().catch(() => {});
    }
  });

  /**
   * @deprecated Use GET /v1/sync/roots/{blobId}/objects/{blobId}
   * with the entryId and revision query parameters for v2 reads.
   */
  app.get("/v1/vaults/:vaultId/blobs/:blobId", blobParams, async (c) => {
    const request = c.req.raw;
    const { vaultId, blobId } = c.req.valid("param");
    const body = await deps.downloadBlob.downloadBlob({
      vaultId,
      blobId,
      token: parseBearerToken(request.headers.get("authorization")),
    });
    if (!body) {
      return c.json({ error: "not_found", message: "blob not found" }, 404);
    }
    return new Response(body);
  });
}
