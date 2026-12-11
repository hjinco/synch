import { onTestFinished, vi } from "vitest";
import {
	createVaultEngine, PersistentMaintenanceScheduler, type MaintenanceAlarm, type VaultEngineDependencies, type VaultSyncStatusWriter,
} from "../../src/server/engine";
import { createMockCoordinatorSocketService } from "./coordinator";
import { createSqliteCoordinator, DEFAULT_TEST_LIMITS } from "./sqlite-coordinator";

export const author = { userId: "user-1", vaultId: "vault-1", localVaultId: "local-1" };

type Options = Pick<VaultEngineDependencies, "runtime" | "socketGateway" | "blobGracePeriodMs" | "createVerifier" | "initialLimits">;

export async function createTestEngine(overrides: Partial<Options> = {}) {
	const sqlite = await createSqliteCoordinator(author.vaultId);
	const objects = new Set<string>();
	const blobStorage = {
		exists: async (key: string) => objects.has(key),
		delete: async (key: string) => { objects.delete(key); },
		deleteMany: vi.fn(async (keys: readonly string[]): Promise<{ failedKeys: string[] }> => {
			for (const key of keys) objects.delete(key);
			return { failedKeys: [] };
		}),
		deleteByPrefix: async (prefix: string) => {
			for (const key of objects) if (key.startsWith(prefix)) objects.delete(key);
		},
	};
	let dueAt: number | null = null;
	const alarm = {
		getAlarm: () => dueAt,
		setAlarm: vi.fn((at: number) => { dueAt = at; }),
		deleteAlarm: () => { dueAt = null; },
	} satisfies MaintenanceAlarm;
	const scheduler = new PersistentMaintenanceScheduler(sqlite.handle, alarm, "[test]");
	const statusWriter = { upsert: vi.fn<VaultSyncStatusWriter["upsert"]>(async () => {}) };
	const engine = createVaultEngine({
		storageHandle: sqlite.handle,
		storage: sqlite.lifecycle,
		socketGateway: createMockCoordinatorSocketService(),
		socketCounter: { count: () => 0 },
		blobStorage,
		objectKeyBuilder: {
			blobObjectKey: (id, blobId) => `${id}/${blobId}`,
			blobObjectKeyPrefix: (id) => `${id}/`,
		},
		maintenanceScheduler: scheduler,
		statusWriter,
		canApplyPolicy: async () => true,
		initialLimits: { readInitialVaultLimits: async () => DEFAULT_TEST_LIMITS },
		readAccess: async () => ({ suspended: false, grants: [] }),
		tokenLifetimeMs: 120_000,
		createVerifier: (requireAccess) => ({
			verifySyncToken: async () => {
				requireAccess({ ...author, accessVersion: 1 });
				return { ...author, sub: author.userId, displayName: "User", accessVersion: 1, exp: Math.floor((overrides.runtime?.now() ?? Date.now()) / 1000) + 120 };
			},
		}),
		...overrides,
	});
	onTestFinished(() => engine.dispose());
	async function upload(blobId: string, size: number) {
		await engine.blobs.stage("token", author.vaultId, blobId, size);
		objects.add(`${author.vaultId}/${blobId}`);
	}
	return { engine, sqlite, objects, blobStorage, alarm, scheduler, statusWriter, upload };
}
