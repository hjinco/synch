import { enqueueBlobDeletion } from "./lifecycle";
import type { VaultActivity } from "../vault/activity";
import { SyncCoordinatorApplicationError } from "../errors";
import type { CoordinatorUnitOfWork } from "../ports/unit-of-work";
import type { SyncTokenVerifier } from "../ports/token-verifier";
import type { BlobGc } from "./gc";

type Dependencies = {
  activity: VaultActivity;
  now: () => number;
  syncTokenService: SyncTokenVerifier;
  unitOfWork: CoordinatorUnitOfWork<"blobs" | "blobReferences" | "state" | "maintenance">;
  gc: Pick<BlobGc, "wake">;
};

export function createBlobOperations(deps: Dependencies) {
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

  async function deleteBlob(token: string | null | undefined, vaultId: string, blobId: string) {
    await deps.syncTokenService.verifySyncToken(token, vaultId);
    deps.unitOfWork.run((stores) => {
      const session = assertVault(vaultId, stores.state);
      if (session.syncPausedAt !== null) throw new SyncCoordinatorApplicationError("sync_paused");
      enqueueBlobDeletion(stores, blobId, deps.now());
    });
    await deps.gc.wake(vaultId);
  }

  return {
    delete: (token: string | null | undefined, vaultId: string, blobId: string) =>
      deps.activity.run(() => deleteBlob(token, vaultId, blobId)),
  };
}
