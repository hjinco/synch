import { afterEach, describe, expect, it, vi } from "vitest";

import { HealthService } from "./health-service";
import { CoordinatorMaintenanceScheduler } from "../../../../../deploy/runtimes/cloudflare/maintenance-scheduler";
import { MaintenanceService } from "./maintenance-service";
import { ACTIVE_WITHOUT_RECENT_COMMIT_MS } from "../../domain/health-policy";
import type { HealthStateStore, VaultHealthSnapshot } from "../ports/outbound";
import { createTestDurableObjectState, type TestJob } from "../../../../../../test/helpers/maintenance-state";

describe("MaintenanceService health flush drain", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("persists the next health deadline via drain when defer cannot move an overdue job", async () => {
		const lastCommitAt = 1_000;
		const now = 61_000;
		const nextDueAt = lastCommitAt + ACTIVE_WITHOUT_RECENT_COMMIT_MS;
		const job: TestJob = {
			key: "health_summary_flush",
			dueAt: now - 1,
			retryCount: 0,
			lastError: null,
			lastErrorAt: null,
			updatedAt: now - 1,
		};
		const ctx = createTestDurableObjectState(job, job.dueAt);
		const scheduler = new CoordinatorMaintenanceScheduler(ctx);
		const deferSpy = vi.spyOn(scheduler, "defer");
		const healthService = new HealthService(
			createStateRepository({
				readHealthSnapshot: vi.fn(() => createSnapshot({ lastCommitAt })),
			}),
			{ upsert: vi.fn(async () => {}) },
			30 * 24 * 60 * 60 * 1000,
			scheduler,
		);
		const maintenanceService = new MaintenanceService(
			scheduler,
			{ runGc: vi.fn(async () => null) },
			healthService,
			{ isPurged: () => false },
		);

		// Drain uses Date.now() internally; freeze it to the overdue flush instant.
		vi.spyOn(Date, "now").mockReturnValue(now);
		await maintenanceService.handleAlarm();

		expect(deferSpy).toHaveBeenCalledWith(
			"health_summary_flush",
			nextDueAt,
			now,
		);
		// Overdue job makes defer a no-op; the returned nextDueAt must reschedule.
		expect(job).toMatchObject({
			key: "health_summary_flush",
			dueAt: nextDueAt,
			retryCount: 0,
		});
		expect(ctx.storage.setAlarm).toHaveBeenCalledWith(nextDueAt);
	});

	it("deletes the health flush job when no future deadline remains", async () => {
		const lastCommitAt = 1_000;
		const now = lastCommitAt + ACTIVE_WITHOUT_RECENT_COMMIT_MS;
		const job: TestJob = {
			key: "health_summary_flush",
			dueAt: now - 1,
			retryCount: 0,
			lastError: null,
			lastErrorAt: null,
			updatedAt: now - 1,
		};
		const ctx = createTestDurableObjectState(job, job.dueAt);
		const scheduler = new CoordinatorMaintenanceScheduler(ctx);
		const healthService = new HealthService(
			createStateRepository({
				readHealthSnapshot: vi.fn(() => createSnapshot({ lastCommitAt })),
			}),
			{ upsert: vi.fn(async () => {}) },
			30 * 24 * 60 * 60 * 1000,
			scheduler,
		);
		const maintenanceService = new MaintenanceService(
			scheduler,
			{ runGc: vi.fn(async () => null) },
			healthService,
			{ isPurged: () => false },
		);

		vi.spyOn(Date, "now").mockReturnValue(now);
		await maintenanceService.handleAlarm();

		expect(job.dueAt).toBe(0);
		expect(ctx.storage.deleteAlarm).toHaveBeenCalled();
	});
});

function createSnapshot(
	overrides: Partial<VaultHealthSnapshot> = {},
): VaultHealthSnapshot {
	return {
		vaultId: "vault-1",
		currentCursor: 1,
		entryCount: 1,
		liveBlobCount: 1,
		stagedBlobCount: 0,
		pendingDeleteBlobCount: 0,
		collectiblePendingDeleteBlobCount: 0,
		storageUsedBytes: 10,
		storageLimitBytes: 100,
		activeLocalVaultCount: 1,
		websocketCount: 1,
		oldestStagedBlobAgeMs: null,
		oldestPendingDeleteAgeMs: null,
		lastCommitAt: 1_000,
		lastGcAt: null,
		...overrides,
	};
}

function createStateRepository(
	overrides: Partial<HealthStateStore> = {},
): HealthStateStore {
	return {
		readHealthSnapshot: vi.fn(() => null),
		readStorageStatus: vi.fn(() => ({
			storageUsedBytes: 0,
			storageLimitBytes: 100,
		})),
		...overrides,
	};
}
