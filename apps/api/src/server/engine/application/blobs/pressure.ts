import { checkStorageQuota } from "../../domain/blobs/quota";
import { GC_MAX_PRESSURE_PASSES, GC_PRESSURE_WAIT_MS, type GcPassResult } from "../../domain/blobs/gc-policy";
import type { CoordinatorStateStore } from "../ports/coordinator-state-store";
import type { EngineRuntime } from "../ports/runtime";
import type { VaultActivity } from "../vault/activity";

type Dependencies = {
	activity: VaultActivity;
	runtime: Pick<EngineRuntime, "now" | "reportError" | "scheduleTimer">;
	state: Pick<CoordinatorStateStore, "readVaultLimits" | "readStorageUsedBytes">;
	hasWork: (now: number) => boolean;
	collect: (deadline: number) => Promise<GcPassResult>;
};

type Round = {
	requiredBytes: number;
	deadline: number;
	resumed: Promise<void>;
};

/** One pause per vault. Draining and all collection passes share the same budget. */
export function createQuotaReclaimer({ activity, runtime, state, hasWork, collect }: Dependencies) {
	let current: Round | undefined;

	async function reclaim(round: Round) {
		for (let pass = 0; pass < GC_MAX_PRESSURE_PASSES; pass++) {
			const now = runtime.now();
			if (activity.isClosed || now >= round.deadline) return;
			const { storageLimitBytes: limit } = state.readVaultLimits();
			if (!limit || round.requiredBytes > limit) return;
			const storage = { storageUsedBytes: state.readStorageUsedBytes(), storageLimitBytes: limit };
			if (!checkStorageQuota(storage, round.requiredBytes)) return;
			if (!hasWork(now)) return;
			if (await collect(round.deadline) === "disabled") return;
		}
	}

	return function reclaimForReservation(sizeBytes: number): Promise<void> {
		if (activity.isClosed) return Promise.resolve();
		if (current) {
			current.requiredBytes = Math.max(current.requiredBytes, sizeBytes);
			return current.resumed;
		}
		const now = runtime.now();
		if (!hasWork(now)) return Promise.resolve();

		const { drained, resumed } = activity.pause();
		const round = { requiredBytes: sizeBytes, deadline: now + GC_PRESSURE_WAIT_MS, resumed };
		current = round;
		// Release waiters on timeout. Keep the round until outstanding work settles
		// so another reservation cannot pause the vault behind the same slow DELETE.
		const cancel = runtime.scheduleTimer(() => activity.resume(), GC_PRESSURE_WAIT_MS);
		void drained.then(() => reclaim(round))
			.catch(error => runtime.reportError("[sync-coordinator] quota cleanup failed", { error }))
			.finally(() => {
				cancel();
				current = undefined;
				activity.resume();
			});
		return resumed;
	};
}
