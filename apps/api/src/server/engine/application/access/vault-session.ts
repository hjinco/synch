import { SyncCoordinatorApplicationError } from "../errors";
import type { CoordinatorStateStore } from "../ports/coordinator-state-store";
import type { EntrySession } from "../ports/session";

export function requireVaultSession(
  author: EntrySession,
  state: Pick<CoordinatorStateStore, "readSessionState">,
  requireSessionAccess: (author: EntrySession) => void,
) {
  requireSessionAccess(author);
  const session = state.readSessionState();
  if (!session || session.vaultId !== author.vaultId)
    throw new SyncCoordinatorApplicationError("vault_mismatch");
  if (session.syncPausedAt !== null) throw new SyncCoordinatorApplicationError("sync_paused");
  return session;
}
