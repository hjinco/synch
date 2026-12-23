import type { StorageStatusSnapshot } from "../../domain/vault-health/state";
import type { ReservationCheck } from "./publications";
import type { MetadataBudget } from "../vault/metadata-budget";
import { V3_UPLOAD_IDLE_MS, type StoredObject } from "../../domain/blobs/v3-objects";
import { revisionConflict } from "../../domain/replication/revision";
import { uploadObjectState, type UploadPlan } from "../../domain/transfers/upload";
import { sameBytes } from "../digest";
import { releaseRootPin, reserveObjectRoot } from "../blobs/v3-objects";
import { check, SyncCoordinatorApplicationError } from "../errors";
import type { EntrySession } from "../ports/session";
import type { CoordinatorStores } from "../ports/unit-of-work";
import type { NewUpload, Upload } from "../ports/upload-store";

export type TransferStores = Pick<
  CoordinatorStores,
  | "leases"
  | "receipts"
  | "uploads"
  | "entries"
  | "objects"
  | "state"
  | "maintenance"
  | "blobReferences"
>;

export type Context = {
  stores: TransferStores;
  quota: StorageStatusSnapshot;
  budget?: MetadataBudget;
  author: EntrySession;
  now: number;
  newId: () => string;
};

type ActiveUpload = {
  upload: Upload & { phase: "open" | "sealed" };
  root: StoredObject;
};

export type UploadStage = ReturnType<typeof beginUpload>["result"];
export type ReadUploadReceipt = () => ReturnType<typeof uploadReceipt>;
export type ReservationWatch = {
  current: ReservationCheck;
  reserved?: (stage: UploadStage, readReceipt: ReadUploadReceipt) => void;
};

function ownedUpload({ stores, author }: Context, transferId: string) {
  const upload = stores.uploads.read(transferId);
  if (upload)
    check(
      upload.userId === author.userId && upload.localVaultId === author.localVaultId,
      "upload_forbidden",
    );
  return upload;
}

function active(ctx: Context, upload: Upload): ActiveUpload {
  const { phase } = upload;
  check(phase === "open" || phase === "sealed", "upload_closed");
  check(upload.expiresAt > ctx.now, "upload_expired");
  const root = ctx.stores.objects.read(upload.rootId);
  check(
    root &&
      root.ownerEntryId === upload.entryId &&
      (root.state === "staged" || root.state === "live") &&
      root.kind === (upload.memberKind === null ? "block" : "manifest"),
    "invalid_object",
  );
  return { upload: { ...upload, phase }, root };
}

export function requireActive(ctx: Context, transferId: string) {
  const upload = ownedUpload(ctx, transferId);
  check(upload, "upload_not_found");
  return active(ctx, upload);
}

export function summary({ upload, root }: ActiveUpload) {
  const {
    transferId,
    phase,
    declaredMembers,
    expectedMembers,
    missingCount,
    memberKind,
    expiresAt,
  } = upload;
  return {
    transferId,
    phase,
    declaredMembers,
    expectedMembers,
    missingCount,
    memberKind,
    expiresAt,
    root: {
      blobId: root.blobId,
      kind: root.kind,
      sizeBytes: root.sizeBytes,
      state: uploadObjectState(root),
    },
  };
}

export function uploadReceipt(
  { stores, author, now }: Context,
  plan: UploadPlan,
  requestHash: Uint8Array,
) {
  const receipt = stores.receipts.read(author.localVaultId, plan.mutationId, now);
  if (!receipt) return null;
  check(receipt.userId === author.userId, "upload_forbidden");
  check(
    receipt.entryId === plan.entryId &&
      receipt.uploadRequestHash &&
      sameBytes(receipt.uploadRequestHash, requestHash),
    "upload_conflict",
  );
  return {
    transferId: plan.transferId,
    phase: "receipt" as const,
    revision: receipt.revision,
    cursor: receipt.cursor,
  };
}

export function beginUpload(
  ctx: Context,
  plan: UploadPlan,
  requestHash: Uint8Array,
  current: ReservationCheck,
) {
  const { now, author, stores } = ctx;
  const { uploads } = stores;
  const { transferId, mutationId, entryId, baseRevision, root, expectedMembers, memberKind } = plan;
  const { localVaultId, userId } = author;
  // Commit may have removed the transfer and advanced the revision already.
  const receipt = uploadReceipt(ctx, plan, requestHash);
  if (receipt) return { created: false, rootGeneration: null, result: receipt };
  const existing = ownedUpload(ctx, transferId);
  check(current(!existing), "upload_cancelled");
  if (existing) {
    check(sameBytes(existing.requestHash, requestHash), "upload_conflict");
    return reservation(active(ctx, existing), false);
  }

  const conflict = revisionConflict(stores.entries.readEntry(entryId), baseRevision);
  if (conflict) throw new SyncCoordinatorApplicationError(conflict.code, conflict);
  ctx.budget?.reserveRoot(author.vaultId, plan);
  const input: NewUpload = {
    transferId,
    mutationId,
    entryId,
    baseRevision,
    localVaultId,
    userId,
    requestHash,
    rootId: root.blobId,
    expectedMembers,
    memberKind,
    expiresAt: now + V3_UPLOAD_IDLE_MS,
  };
  for (const writer of uploads.writers(input)) {
    check(writer.expiresAt <= now, "upload_conflict");
    releaseRootPin(stores, writer.transferId, now, "upload");
  }
  reserveObjectRoot(
    ctx,
    input,
    root,
    plan.reuseRoot ? "reuse" : "new",
    now,
    ctx.newId,
    plan.checksum,
  );
  ctx.budget?.verify(author.vaultId);
  return reservation(requireActive(ctx, transferId), true);
}

function reservation(current: ActiveUpload, created: boolean) {
  return { created, rootGeneration: current.root.storageGeneration, result: summary(current) };
}

export function renewUpload(ctx: Context, transferId: string) {
  const current = requireActive(ctx, transferId);
  const expiresAt = Math.max(current.upload.expiresAt, ctx.now + V3_UPLOAD_IDLE_MS);
  // The earlier alarm rechecks the database before scheduling its next pass.
  if (expiresAt > current.upload.expiresAt) ctx.stores.uploads.renew(transferId, expiresAt);
  return { ...summary(current), expiresAt };
}

export function sealManifest(ctx: Context, transferId: string) {
  const current = requireActive(ctx, transferId);
  const { upload, root } = current;
  check(root.kind === "manifest", "invalid_root_kind");
  if (upload.phase === "sealed") return summary(current);
  // A confirmed manifest has already validated every new page. Do not
  // walk shared descendants again at seal or commit time.
  check(
    root.state === "live" &&
      root.ioUntil === null &&
      upload.missingCount === 0 &&
      upload.expectedMembers > 0 &&
      upload.declaredMembers === upload.expectedMembers,
    "manifest_incomplete",
  );
  const expiresAt = Math.max(upload.expiresAt, ctx.now + V3_UPLOAD_IDLE_MS);
  ctx.stores.uploads.seal(transferId, expiresAt);
  return { ...summary(current), phase: "sealed" as const, expiresAt };
}

export function cancelUpload(ctx: Context, transferId: string) {
  const upload = ownedUpload(ctx, transferId);
  if (!upload || upload.phase === "committed" || upload.phase === "closed") return false;
  return releaseRootPin(ctx.stores, transferId, ctx.now, "upload");
}
