import type { SyncTokenVerifier } from "./token-verifier";
import { SocketConnectionService, type VaultInitializer } from "./socket-connection-service";
import { checkCursor } from "../errors";
import type { HealthStateStore } from "../storage/health-store";
import type { LocalVaultConnectionStore } from "../storage/local-vault-connection-store";
import type { CoordinatorStateStore } from "../storage/coordinator-state-store";
import { publicLimits } from "../vault/state";
import type { SocketSession } from "./session";

type Dependencies = {
	state: Pick<CoordinatorStateStore, "currentCursor" | "readVaultLimits">;
	connections: LocalVaultConnectionStore;
	verifier: SyncTokenVerifier;
	lifecycle: VaultInitializer & { isPurged(): boolean };
	requireAccess: (session: SocketSession) => void;
	healthStore: Pick<HealthStateStore, "readStorageStatus">;
	healthService: { scheduleSummaryFlush(): Promise<void> };
};

export function createConnections(deps: Dependencies) {
	const sessions = new SocketConnectionService(
		deps.verifier,
		deps.lifecycle,
		deps.healthService,
		deps.requireAccess,
	);

	async function hello(session: SocketSession, lastKnownCursor: number) {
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

	return {
		requireAccess: deps.requireAccess,
		prepare: sessions.prepareSocketSession.bind(sessions),
		assertSessionAccess: sessions.assertSessionAccess.bind(sessions),
		opened: sessions.completeSocketOpen.bind(sessions),
		hello,
		async detach(this: void, session: SocketSession) {
			deps.connections.deleteLocalVaultConnection(session.userId, session.localVaultId);
			await deps.healthService.scheduleSummaryFlush();
		},
		async closed(this: void) {
			if (!deps.lifecycle.isPurged()) await deps.healthService.scheduleSummaryFlush();
		},
	};
}
