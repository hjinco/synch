import { SyncCoordinatorApplicationError } from "../errors";
import type { VaultConnections } from "../connections/session";
import type { CoordinatorStateStore } from "../storage/coordinator-state-store";
import type { SyncPauseState } from "./state";

const MANUAL_SYNC_PAUSE_PREFIX = "manual: ";

export function createPauseControls(
	state: Pick<
		CoordinatorStateStore,
		"vaultStateExistsFor" | "readSyncPause" | "clearSyncPause" | "pauseSync"
	>,
	sockets: Pick<VaultConnections, "closeAllSockets">,
) {
	function readSyncPause(vaultId: string): SyncPauseState | null {
		if (!state.vaultStateExistsFor(vaultId)) {
			return null;
		}
		return state.readSyncPause();
	}

	function setSyncPause(vaultId: string, reason: string | null): { syncPause: SyncPauseState | null } {
		if (!state.vaultStateExistsFor(vaultId)) {
			throw new SyncCoordinatorApplicationError("not_found");
		}
		const pause = state.readSyncPause();
		// A manual action must never overwrite or clear a data-integrity repair pause.
		if (pause && !pause.reason.startsWith(MANUAL_SYNC_PAUSE_PREFIX)) {
			throw new SyncCoordinatorApplicationError("sync_repair_required", {
				message: "vault requires sync repair before changing its pause state",
			});
		}
		if (reason === null) {
			state.clearSyncPause();
		} else {
			state.pauseSync(Date.now(), MANUAL_SYNC_PAUSE_PREFIX + reason);
			// Preserve the close reason understood by existing plugin versions.
			sockets.closeAllSockets(1013, "sync paused for vault repair");
		}
		console.info("[sync-admin]", {
			vaultId,
			action: reason === null ? "resume" : "pause",
			reason,
			at: Date.now(),
		});
		return { syncPause: state.readSyncPause() };
	}

	return { readSyncPause, setSyncPause };
}
