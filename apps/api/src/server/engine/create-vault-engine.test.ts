import { afterEach, expect, it } from "vitest";
import {
	createBlobObjectRepository,
	createMockCoordinatorSocketService,
} from "../../../test/helpers/coordinator";
import {
	closeAllTestSqliteCoordinators,
	createSqliteCoordinator,
	DEFAULT_TEST_LIMITS,
} from "../../../test/helpers/sqlite-coordinator";
import { createVaultEngine } from "./create-vault-engine";

afterEach(closeAllTestSqliteCoordinators);

it("rechecks the vault pause before accepting a prepared socket", async () => {
	const { vaultId, handle, lifecycle, cursorStore } = await createSqliteCoordinator();
	const engine = createVaultEngine({
		storageHandle: handle,
		storage: lifecycle,
		socketGateway: createMockCoordinatorSocketService(),
		socketCounter: { count: () => 0 },
		blobStorage: createBlobObjectRepository(),
		objectKeyBuilder: {
			blobObjectKey: (id, blobId) => `${id}/${blobId}`,
			blobObjectKeyPrefix: (id) => `${id}/`,
		},
		maintenanceScheduler: { defer: async () => {}, drain: async () => {} },
		statusWriter: { upsert: async () => {} },
		canApplyPolicy: async () => true,
		initialLimits: { readInitialVaultLimits: async () => DEFAULT_TEST_LIMITS },
		readAccess: async () => ({ suspended: false, grants: [] }),
		tokenLifetimeMs: 120_000,
		createVerifier: (requireAccess) => ({
			verifySyncToken: async () => {
				const userId = "user-1";
				const accessVersion = 1;
				requireAccess({ vaultId, userId, accessVersion });
				return {
					sub: userId,
					vaultId,
					accessVersion,
					localVaultId: "local-vault-1",
					displayName: "User",
					exp: Math.floor(Date.now() / 1000) + 120,
				};
			},
		}),
	});

	try {
		const prepared = await engine.connections.prepare("token", vaultId);
		cursorStore.pauseSync(Date.now(), "repair required");

		expect(() => engine.connections.assertSessionAccess(prepared)).toThrow(
			expect.objectContaining({ status: 503, code: "sync_paused" }),
		);

		cursorStore.clearSyncPause();
		const reconnected = await engine.connections.prepare("token", vaultId);
		expect(() => engine.connections.assertSessionAccess(reconnected)).not.toThrow();
	} finally {
		engine.dispose();
	}
});
