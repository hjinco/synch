import { afterEach, describe, expect, it, vi } from "vitest";

import { VaultService } from "./vault-service";
import {
	closeAllTestSqliteCoordinators,
	createSqliteCoordinator,
} from "../../../../../../test/helpers/sqlite-coordinator";
import type { VaultStateLimits } from "../dto/types";

afterEach(() => {
	closeAllTestSqliteCoordinators();
});

describe("VaultService.refreshStoredVaultPolicy", () => {
	it("applies changed limits to the stored vault and tells clients", async () => {
		const { sqlite, service, socketGateway, healthService } = await setup();
		const limits = { ...sqlite.cursorStore.readVaultLimits(), versionHistoryRetentionDays: 90 };

		await expect(service.refreshStoredVaultPolicy(limits)).resolves.toEqual({ applied: true });

		expect(sqlite.cursorStore.readVersionHistoryRetentionDays()).toBe(90);
		expect(socketGateway.broadcastPolicyUpdated).toHaveBeenCalledOnce();
		expect(healthService.scheduleSummaryFlush).toHaveBeenCalledOnce();
	});

	it("does nothing when the limits are unchanged", async () => {
		const { sqlite, service, socketGateway, healthService } = await setup();

		await expect(
			service.refreshStoredVaultPolicy(sqlite.cursorStore.readVaultLimits()),
		).resolves.toEqual({ applied: false });

		expect(socketGateway.broadcastPolicyUpdated).not.toHaveBeenCalled();
		expect(healthService.scheduleSummaryFlush).not.toHaveBeenCalled();
	});

	it("does nothing for a purged vault", async () => {
		const { sqlite, service, socketGateway } = await setup();
		await sqlite.lifecycle.purgeVaultState();
		const limits: VaultStateLimits = {
			storageLimitBytes: 0,
			maxFileSizeBytes: 0,
			versionHistoryRetentionDays: 90,
		};

		await expect(service.refreshStoredVaultPolicy(limits)).resolves.toEqual({ applied: false });
		expect(socketGateway.broadcastPolicyUpdated).not.toHaveBeenCalled();
	});
});

async function setup() {
	const sqlite = await createSqliteCoordinator();
	const socketGateway = { broadcastPolicyUpdated: vi.fn(), closeAllSockets: vi.fn() };
	const healthService = { scheduleSummaryFlush: vi.fn(async () => {}) };
	const service = new VaultService(
		sqlite.lifecycle,
		sqlite.cursorStore,
		sqlite.healthStore,
		socketGateway,
		{
			exists: async () => true,
			delete: async () => {},
			deleteMany: async () => ({ failedKeys: [] }),
			deleteByPrefix: async () => {},
		},
		{
			blobObjectKey: (vaultId, blobId) => `${vaultId}/${blobId}`,
			blobObjectKeyPrefix: (vaultId) => `${vaultId}/`,
		},
		{
			readInitialVaultLimits: async () => {
				throw new Error("refresh must not read limits from the database");
			},
		},
		healthService,
		sqlite.unitOfWork,
		{ scheduleNow: vi.fn(async () => {}), readNextGcAt: vi.fn(() => null) },
	);
	return { sqlite, service, socketGateway, healthService };
}
