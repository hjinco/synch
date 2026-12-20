import {
  SyncCoordinatorApplicationError,
  type DeferredBlock,
  type StreamingUpload,
  type UploadPlan,
} from "../../../engine";
import { decimal, parse } from "./headers";
import { emptyBody } from "./request";
import { readBlockBatch } from "./block-batch";

type BatchPlan = UploadPlan & { checksum: Uint8Array };

// Internal request-scoped callbacks. The public HTTP request carries neither
// a storage key nor any way to assert that an object was persisted.
export type UploadSource = {
  hasBody: boolean;
  length: string | null;
  isEmpty: () => Promise<boolean>;
  batch: () => Promise<{ plans: BatchPlan[] } | { error: string }>;
  readBlock: (
    transferId: string,
    released: string[],
    verifyAtStorage?: true,
  ) => Promise<string | null>;
  verifyBlock?: (transferId: string, size: number, checksum: Uint8Array) => Promise<string | null>;
  prepare: (key: string, size: number, checksum: Uint8Array) => Promise<string | null>;
  put: (
    transferId: string | null,
    key: string,
    size: number,
    checksum: Uint8Array,
    handlesBadDigest?: true,
  ) => ReturnType<StreamingUpload["put"]>;
};

export async function requireEmpty(request: Request, source?: UploadSource) {
  if (!source) return emptyBody(request);
  if (!(await source.isEmpty())) throw new SyncCoordinatorApplicationError("invalid_request");
}

export function uploadBody(request: Request, sizeBytes: number, source?: UploadSource) {
  const body = source ?? request.body;
  if (!body || (source && !source.hasBody))
    throw new SyncCoordinatorApplicationError("invalid_request");
  const length = source ? source.length : request.headers.get("content-length");
  if (length !== null && parse(decimal, length) !== sizeBytes) {
    throw new SyncCoordinatorApplicationError("size_mismatch");
  }
  if (!("put" in body)) return body;
  return {
    async prepare(key, size, checksum) {
      const error = await body.prepare(key, size, checksum);
      if (error) throw new SyncCoordinatorApplicationError(error);
    },
    put: (key, size, checksum) => body.put(null, key, size, checksum, true),
  } satisfies StreamingUpload;
}

export async function batchItems(request: Request, signal: AbortSignal, source?: UploadSource) {
  if (!source) {
    const batch = await readBlockBatch(request, signal);
    return batch.plans.map((plan) => ({
      plan,
      read: async () => (await batch.read(plan.transferId)).bytes,
    }));
  }
  const response = await source.batch();
  if ("error" in response) throw new SyncCoordinatorApplicationError(response.error);
  // Replays and rejected reservations don't call put(). Reclaim their
  // Worker-side buffers on the next read without a separate RPC per file.
  const released: string[] = [];
  return response.plans.map((plan) => ({
    plan,
    async read() {
      const error = await source.readBlock(plan.transferId, released.splice(0), true);
      if (error) throw new SyncCoordinatorApplicationError(error);
      return {
        async verifyWithoutPut() {
          // Older Workers already validated every block in readBlock.
          const error = await source.verifyBlock?.(
            plan.transferId,
            plan.root.sizeBytes,
            plan.checksum,
          );
          if (error) throw new SyncCoordinatorApplicationError(error);
        },
        put: (key, size, checksum) => source.put(plan.transferId, key, size, checksum, true),
      } satisfies DeferredBlock;
    },
    release() {
      released.push(plan.transferId);
    },
  }));
}
