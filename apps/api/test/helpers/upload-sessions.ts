import { TransferAdmissions } from "../../src/server/engine/application/transfers/admission";
import type { MetadataBudget } from "../../src/server/engine/application/vault/metadata-budget";
import { createDownloads } from "../../src/server/engine/application/downloads/operations";
import { createHash } from "node:crypto";
import { createV3Commit } from "../../src/server/engine/application/entries/commit-v3";
import { SqliteCoordinatorUnitOfWork } from "../../src/server/engine/adapters/sqlite/unit-of-work";
import { systemRuntime } from "../../src/server/engine/adapters/runtime";
import { PendingPublications } from "../../src/server/engine/application/transfers/publications";
import { createUploadSessions } from "../../src/server/engine/application/transfers/operations";
import { VaultActivity } from "../../src/server/engine/application/vault/activity";
import { blobObjectKey } from "../../src/server/platform/blob/object-key";
import type {
  CiphertextStorage,
  CoordinatorStorageHandle,
  VaultOperations,
} from "../../src/server/engine";
import type { EntrySession } from "../../src/server/engine/application/ports/session";
import type { ObjectSpec } from "../../src/server/engine/domain/blobs/v3-objects";
import type { UploadPlan } from "../../src/server/engine/domain/transfers/upload";
import { testId } from "./uuid";

const ciphertext = new Uint8Array(64);
const digest = createHash("sha256").update(ciphertext).digest();

export function uploadPlan(
  label: string,
  memberKind: UploadPlan["memberKind"] = null,
  expectedMembers = 0,
): UploadPlan {
  return {
    transferId: testId("transfer-" + label),
    entryId: testId("entry"),
    mutationId: testId("mutation-" + label),
    baseRevision: 0,
    memberKind,
    expectedMembers,
    reuseRoot: false,
    root: {
      kind: memberKind ? "manifest" : "block",
      blobId: testId("root-" + label),
      sizeBytes: 64,
    },
    checksum: memberKind ? undefined : new Uint8Array(digest),
  };
}

export function objectRequest(plan: UploadPlan, spec: ObjectSpec = plan.root, pageId?: string) {
  return {
    transferId: plan.transferId,
    kind: spec.kind,
    blobId: spec.blobId,
    sizeBytes: spec.sizeBytes,
    pageId,
    checksum: new Uint8Array(digest),
  };
}

export async function confirmUpload(
  uploads: VaultOperations["uploads"],
  actor: EntrySession,
  plan: UploadPlan,
  spec?: ObjectSpec,
  pageId?: string,
) {
  const request = objectRequest(plan, spec, pageId);
  return uploads.put(actor, request, new Response(ciphertext).body!);
}

export function restoredSessions(
  handle: CoordinatorStorageHandle,
  now: () => number,
  blobStorage: CiphertextStorage = {
    async putCiphertext() {
      return "stored";
    },
    async exists() {
      throw new Error("unexpected HEAD");
    },
    async download() {
      throw new Error("unexpected GET");
    },
  },
  budget?: MetadataBudget,
) {
  const unitOfWork = new SqliteCoordinatorUnitOfWork(handle);
  const shared = {
    unitOfWork,
    budget,
    admissions: new TransferAdmissions(),
    publications: new PendingPublications(),
    activity: new VaultActivity(now),
    runtime: { ...systemRuntime, now, reportError: () => {} },
    requireSessionAccess(actor: EntrySession) {
      if (actor.authExpiresAt <= now()) throw new Error("invalid_token");
    },
  };
  const wake = async () => {};
  const { commitV3 } = createV3Commit({ ...shared, wake });
  const downloads = createDownloads({
    ...shared,
    wake,
    requireVaultAccess: () => {},
    objectKeyBuilder: { blobObjectKey },
    blobStorage,
  });
  const uploads = createUploadSessions({
    ...shared,
    objectKeyBuilder: { blobObjectKey },
    blobStorage,
    gc: { wake, reclaimForReservation: async () => {} },
    notifyStorageStatusChanged: () => {},
  });
  return { uploads, downloads, commitV3, stores: unitOfWork.stores };
}
