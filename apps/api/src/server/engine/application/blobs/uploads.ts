import { canReadBlob } from "./references";
import { enqueueBlobDeletion } from "./lifecycle";
import type { VaultActivity } from "../vault/activity";
import type { BlobOperationLocks } from "./operation-locks";
import { SyncCoordinatorApplicationError } from "../errors";
import { STAGED_BLOB_STALE_MS } from "../../domain/blobs/model";
import { decideV2BlobStage, type BlobStageDecision } from "../../domain/blobs/policy";
import { isBlobPinned } from "../../domain/blobs/lifecycle";
import type { CoordinatorStores, CoordinatorUnitOfWork } from "../ports/unit-of-work";
import type { SyncTokenVerifier } from "../ports/token-verifier";
import type { VaultConnections } from "../ports/session";
import type { BlobGc } from "./gc";
import type { StorageChangeNotifications } from "../ports/health-store";

type Dependencies = {
  activity: VaultActivity;
  blobLocks: BlobOperationLocks;
  now: () => number;
  syncTokenService: SyncTokenVerifier;
  unitOfWork: CoordinatorUnitOfWork<"blobs" | "blobReferences" | "state" | "maintenance">;
  gc: Pick<BlobGc, "reclaimForReservation" | "wake">;
  socketService: Pick<VaultConnections, "closeAllSockets">;
  blobGracePeriodMs: number;
  healthService: StorageChangeNotifications;
};

export function createBlobOperations(deps: Dependencies) {
  async function stageBlob(
    token: string | null | undefined,
    vaultId: string,
    blobId: string,
    sizeBytes: number,
  ): Promise<void> {
    async function reserveLocked() {
      // A queued commit or quota cleanup may outlive the token.
      await deps.syncTokenService.verifySyncToken(token, vaultId);
      const now = deps.now();
      const deadline = now + deps.blobGracePeriodMs;
      return deps.unitOfWork.run((stores) => {
        if (deps.activity.isClosed) throw new SyncCoordinatorApplicationError("not_found");
        const session = assertVault(vaultId, stores.state);
        const decision = stageBlobRecord(stores, blobId, sizeBytes, now, deadline, session);
        if (decision.kind !== "staged") return decision;
        const wake = stores.maintenance.enqueueEarlier("blob_gc", deadline, now);
        return { kind: "staged" as const, wake };
      });
    }

    async function reserve(waited: boolean) {
      const result = await deps.blobLocks.run([blobId], reserveLocked);
      if (result.kind !== "staged") return { ...result, waited };
      if (result.wake) await deps.gc.wake(vaultId);
      deps.healthService.notifyStorageStatusChanged();
      return result;
    }

    // Release admission and the key lock before requesting a drain. Requests
    // admitted after a pause have already seen the reclaimed bytes.
    let result = await deps.activity.run(reserve);
    if (
      result.kind === "rejected" &&
      result.code === "quota_exceeded" &&
      !result.waited &&
      sizeBytes <= result.storageLimitBytes
    ) {
      await deps.gc.reclaimForReservation(sizeBytes);
      result = await deps.activity.run(reserve);
    }
    if (result.kind === "rejected") throwBlobStageError(blobId, result);
    if (result.kind === "sync_paused") {
      deps.socketService.closeAllSockets(1013, "sync paused for vault repair");
      throw syncPausedError();
    }
  }

  function assertVault(vaultId: string, state = deps.unitOfWork.stores.state) {
    const stored = state.readSessionState();
    if (stored === null) {
      throw new SyncCoordinatorApplicationError("sync_state_uninitialized", {
        message: "vault sync state is not initialized",
      });
    }
    if (stored.vaultId !== vaultId) throw new SyncCoordinatorApplicationError("vault_mismatch");
    return stored;
  }

  function canRead(vaultId: string, blobId: string) {
    const stores = deps.unitOfWork.stores;
    if (deps.activity.isClosed) return false;
    const session = stores.state.readSessionState();
    if (session?.vaultId !== vaultId) return false;
    if (session.syncPausedAt !== null) throw syncPausedError();
    return canReadBlob(stores, blobId, deps.now());
  }

  async function abortStagedBlob(vaultId: string, blobId: string) {
    assertVault(vaultId);
    // The reservation and GC deadline were committed together. Retain the
    // original grace period in case another upload attempt is in progress.
    if (deps.unitOfWork.stores.blobs.readBlob(blobId)?.state === "staged") {
      await deps.gc.wake(vaultId);
    }
  }

  async function deleteBlob(token: string | null | undefined, vaultId: string, blobId: string) {
    await deps.syncTokenService.verifySyncToken(token, vaultId);
    deps.unitOfWork.run((stores) => {
      const session = assertVault(vaultId, stores.state);
      if (session.syncPausedAt !== null) throw syncPausedError();
      enqueueBlobDeletion(stores, blobId, deps.now());
    });
    await deps.gc.wake(vaultId);
  }

  return {
    stage: stageBlob,
    abort: abortStagedBlob,
    canRead: (vaultId: string, blobId: string, token?: string | null) =>
      deps.activity.run(async (waited) => {
        // The public handler verified the token before calling the coordinator.
        if (waited) await deps.syncTokenService.verifySyncToken(token, vaultId);
        return canRead(vaultId, blobId);
      }),
    delete: (token: string | null | undefined, vaultId: string, blobId: string) =>
      deps.activity.run(() => deleteBlob(token, vaultId, blobId)),
  };
}

export function stageBlobRecord(
  stores: Pick<CoordinatorStores, "blobs" | "blobReferences" | "state">,
  blobId: string,
  sizeBytes: number,
  now: number,
  deleteAfter: number,
  session = stores.state.readSessionState(),
) {
  if (!session) throw new SyncCoordinatorApplicationError("sync_state_uninitialized");
  if (session.syncPausedAt !== null) {
    return { kind: "sync_paused", reason: session.syncPauseReason ?? "vault sync paused" } as const;
  }
  const blob = stores.blobs.readBlob(blobId);
  if (blob && (blob.kind !== "whole" || blob.ioUntil !== null)) {
    return { kind: "rejected", code: "blob_already_live", sizeBytes } as const;
  }
  const decision = decideV2BlobStage({
    blobId,
    sizeBytes,
    now,
    staleAfterMs: STAGED_BLOB_STALE_MS,
    existing: blob,
    isPinned: blob ? isBlobPinned(stores.blobReferences.read(blobId, now)) : false,
    storage: session,
  });
  if (decision.kind === "sync_paused") stores.state.pauseSync(now, decision.reason);
  if (decision.kind === "staged") {
    stores.blobs.persistStage(blobId, { sizeBytes, now, deleteAfter });
    if (decision.storageDeltaBytes > 0)
      stores.state.adjustStorageUsedBytes(decision.storageDeltaBytes);
  }
  return decision;
}

function syncPausedError() {
  return new SyncCoordinatorApplicationError("sync_paused");
}

function throwBlobStageError(
  blobId: string,
  decision: Extract<BlobStageDecision, { kind: "rejected" }>,
): never {
  switch (decision.code) {
    case "blob_already_live":
      throw new SyncCoordinatorApplicationError("blob_already_live", {
        message: `blob ${blobId} is already live`,
        blobId,
      });
    case "blob_size_changed":
      throw new SyncCoordinatorApplicationError("blob_size_changed", {
        message: `blob ${blobId} size changed between staged uploads`,
        blobId,
        previousSizeBytes: decision.previousSizeBytes,
        sizeBytes: decision.sizeBytes,
      });
    case "quota_exceeded":
      throw new SyncCoordinatorApplicationError("quota_exceeded", {
        message: `vault storage quota exceeded: ${decision.usedBytes + decision.sizeBytes}/${decision.storageLimitBytes} bytes`,
        storageLimitBytes: decision.storageLimitBytes,
        sizeBytes: decision.sizeBytes,
        usedBytes: decision.usedBytes,
      });
  }
}
