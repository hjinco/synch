import type { CommitMutationMessage, CommitMutationsMessage, SocketSession } from "./types";
import type { BlobService } from "./blob/blob-service";
import type { BlobGcService } from "./blob/blob-gc-service";
import type { EntryService } from "./history/entry-service";
import type { HealthService } from "./maintenance/health-service";
import type { MaintenanceService } from "./maintenance/maintenance-service";
import type { MutationService } from "./mutation/mutation-service";
import type { SocketConnectionService } from "./connection/socket-connection-service";
import type { VaultService } from "./maintenance/vault-service";

type CoordinatorApiServices = {
	blobService: BlobService;
	blobGcService: BlobGcService;
	entryService: EntryService;
	healthService: HealthService;
	maintenanceService: MaintenanceService;
	mutationService: MutationService;
	socketConnectionService: SocketConnectionService;
	vaultService: VaultService;
};

export type CoordinatorApi = ReturnType<typeof bindCoordinatorApi>;

export function bindCoordinatorApi({
	blobService, blobGcService, entryService, healthService, maintenanceService,
	mutationService, socketConnectionService, vaultService,
}: CoordinatorApiServices) {
	return {
		setSyncPause: vaultService.setSyncPause.bind(vaultService),
		readSyncPause: vaultService.readSyncPause.bind(vaultService),
		repairSyncState: vaultService.repairSyncState.bind(vaultService),
		detachLocalVault: vaultService.detachLocalVault.bind(vaultService),
		applyVaultPolicy: vaultService.applyVaultPolicy.bind(vaultService),
		purgeVault: vaultService.purgeVault.bind(vaultService),
		listEntryStates: entryService.listEntryStates.bind(entryService),
		listEntryVersions: entryService.listEntryVersions.bind(entryService),
		listDeletedEntries: entryService.listDeletedEntries.bind(entryService),
		restoreEntryVersion: entryService.restoreEntryVersion.bind(entryService),
		restoreEntryVersions: entryService.restoreEntryVersions.bind(entryService),
		purgeDeletedEntries: entryService.purgeDeletedEntries.bind(entryService),
		stageBlob: blobService.stageBlob.bind(blobService),
		abortStagedBlob: blobService.abortStagedBlob.bind(blobService),
		deleteBlob: blobService.deleteBlob.bind(blobService),
		runGc: blobGcService.runGc.bind(blobGcService),
		prepareSocketSession: socketConnectionService.prepareSocketSession.bind(socketConnectionService),
		completeSocketOpen: socketConnectionService.completeSocketOpen.bind(socketConnectionService),
		assertSessionAccess: socketConnectionService.assertSessionAccess.bind(socketConnectionService),
		handleAlarm: maintenanceService.handleAlarm.bind(maintenanceService),
		commitMutation: (session: SocketSession, message: CommitMutationMessage) =>
			mutationService.commitMutation(session, message),
		commitMutations: (session: SocketSession, message: CommitMutationsMessage) =>
			mutationService.commitMutations(session, message),
		handleSocketClose: async () => {
			if (!vaultService.isPurged()) await healthService.scheduleSummaryFlush();
		},
		flushHealthSummary: async (...args: Parameters<HealthService["flushSummary"]>) => {
			await healthService.flushSummary(...args);
		},
	};
}
