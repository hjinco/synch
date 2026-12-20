import { waitUntil } from "cloudflare:workers";
import { SyncCoordinatorApplicationError, VerifiedBlock } from "../../../server/engine";
import {
  CoordinatorClient,
  emptyBody,
  readBlockBatch,
  type UploadSource,
} from "../../../server/modules/sync";
import type { CloudflareRuntimeEnv } from "./config";
import { R2BlobObjectStorage } from "./r2-object-storage";
import { StreamedPut } from "./streamed-put";

export class WorkerCoordinatorClient extends CoordinatorClient {
  constructor(private readonly env: Pick<CloudflareRuntimeEnv, "SYNC_COORDINATOR" | "SYNC_BLOBS">) {
    super(env.SYNC_COORDINATOR);
  }

  override async upload(vaultId: string, request: Request): Promise<Response> {
    const stub = this.env.SYNC_COORDINATOR.getByName(vaultId);
    const upload = workerUpload(request, new R2BlobObjectStorage(this.env.SYNC_BLOBS));
    // Only headers and RPC callbacks cross the binding. Both the request
    // stream and the R2 PUT belong to this Worker's HTTP event.
    const metadata = new Request(request.url, { method: request.method, headers: request.headers });
    try {
      using response = await stub.upload(metadata, upload.source, upload.cancelled);
      return new Response(response.body, response);
    } finally {
      upload.close();
    }
  }
}

function workerUpload(request: Request, storage: R2BlobObjectStorage) {
  let stream: StreamedPut | undefined;
  let batch: Awaited<ReturnType<typeof readBlockBatch>> | undefined;
  const blocks = new Map<string, Uint8Array<ArrayBuffer>>();
  const closed = new AbortController();
  const signal = AbortSignal.any([request.signal, closed.signal]);
  // Bridge cancellation without serializing an AbortSignal over RPC.
  const cancelled = Promise.withResolvers<boolean>();
  const abort = () => cancelled.resolve(true);
  if (request.signal.aborted) abort();
  else request.signal.addEventListener("abort", abort, { once: true });
  const source: UploadSource = {
    hasBody: !!request.body,
    length: request.headers.get("content-length"),
    async isEmpty() {
      try {
        await emptyBody(request);
        return true;
      } catch {
        return false;
      }
    },
    async batch() {
      if (request.signal.aborted) return { error: "upload_cancelled" };
      try {
        batch = await readBlockBatch(request, signal);
        return { plans: batch.plans };
      } catch (error) {
        if (request.signal.aborted) return { error: "upload_cancelled" };
        if (closed.signal.aborted) return { error: "batch_timeout" };
        if (error instanceof SyncCoordinatorApplicationError) return { error: error.code };
        throw error;
      }
    },
    async readBlock(transferId, released, verifyAtStorage) {
      for (const id of released) blocks.delete(id);
      if (!batch) return "invalid_batch";
      try {
        const { bytes, plan } = await batch.read(transferId);
        // A previous coordinator can still serve a request during rollout.
        // It assumes readBlock has checked even a replay that skips PUT.
        if (!verifyAtStorage)
          await VerifiedBlock.from(bytes, {
            sizeBytes: plan.root.sizeBytes,
            checksum: plan.checksum,
          });
        if (signal.aborted) return "upload_cancelled";
        // A legacy subarray can retain the entire batch during a slow PUT.
        blocks.set(
          transferId,
          bytes.byteLength === bytes.buffer.byteLength ? bytes : new Uint8Array(bytes),
        );
        return null;
      } catch (error) {
        if (error instanceof SyncCoordinatorApplicationError) return error.code;
        throw error;
      }
    },
    async verifyBlock(transferId, sizeBytes, checksum) {
      const bytes = blocks.get(transferId);
      if (!bytes) return "invalid_batch";
      try {
        await VerifiedBlock.from(bytes, { sizeBytes, checksum });
        return null;
      } catch (error) {
        if (error instanceof SyncCoordinatorApplicationError) return error.code;
        throw error;
      }
    },
    async prepare(key, size, checksum) {
      if (stream || !request.body) return "invalid_request";
      stream = new StreamedPut(storage, key, size, checksum);
      return stream.prepare(request.body, signal);
    },
    async put(transferId, key, size, checksum, handlesBadDigest) {
      if (signal.aborted) return "absent";
      let result;
      if (transferId === null && stream) {
        result = stream.finish(key, signal);
      } else {
        const bytes = transferId && blocks.get(transferId);
        if (!bytes || bytes.byteLength !== size) throw new Error("No prepared upload");
        blocks.delete(transferId);
        // A partial response may precede completion of admitted writes.
        result = storage.putVerified(key, new Response(bytes).body!, size, checksum);
        waitUntil(result.catch(() => {}));
      }
      const outcome = await result;
      // Older coordinators only know how to unpin a definitive failure
      // as absent. Never send them an unrecognized settlement outcome.
      return outcome === "checksum_mismatch" && !handlesBadDigest ? "absent" : outcome;
    },
  };
  return {
    source,
    cancelled: () => cancelled.promise,
    close() {
      request.signal.removeEventListener("abort", abort);
      cancelled.resolve(false);
      closed.abort();
      blocks.clear();
      stream?.close();
    },
  };
}
