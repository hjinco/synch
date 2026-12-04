import { checkCursor } from "../errors";
import type { HealthStateStore, LocalVaultConnectionStore, VaultStateStore } from "../storage";
import { publicLimits } from "../vault/state";
import type { SocketSession } from "./session";

type Dependencies = {
	state: Pick<VaultStateStore, "currentCursor" | "readVaultLimits">;
	connections: Pick<LocalVaultConnectionStore, "recordLocalVaultConnection">;
	healthStore: Pick<HealthStateStore, "readStorageStatus">;
	healthService: { scheduleSummaryFlush(): Promise<void> };
};

export async function hello(deps: Dependencies, session: SocketSession, lastKnownCursor: number) {
	checkCursor(lastKnownCursor, deps.state.currentCursor());
	deps.connections.recordLocalVaultConnection(session.userId, session.localVaultId, Date.now());
	const policy = publicLimits(deps.state.readVaultLimits());
	await deps.healthService.scheduleSummaryFlush();
	return {
		cursor: deps.state.currentCursor(),
		policy,
		storageStatus: deps.healthStore.readStorageStatus(),
	};
}
