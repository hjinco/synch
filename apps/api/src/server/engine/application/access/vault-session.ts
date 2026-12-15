import { SyncCoordinatorApplicationError } from "../errors";
import type { CoordinatorStateStore } from "../ports/coordinator-state-store";
import type { EntrySession } from "../ports/session";

export function requireVaultSession(
	author: EntrySession,
	state: Pick<CoordinatorStateStore, "readVaultId" | "readSyncPause">,
	requireSessionAccess: (author: EntrySession) => void,
) {
	requireSessionAccess(author);
	if (state.readVaultId() !== author.vaultId) throw new SyncCoordinatorApplicationError("vault_mismatch");
	if (state.readSyncPause()) throw new SyncCoordinatorApplicationError("sync_paused");
}
