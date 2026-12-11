import { SyncCoordinatorApplicationError } from "../errors";
import type { CoordinatorUnitOfWork } from "../storage/unit-of-work";
import { enqueueCommitMaintenance, wakeCommittedMaintenance } from "../maintenance/jobs";
import { applyMutation, type MutationBatch } from "./apply-mutation";
import type { EntryAuthor, CommitMutationBatchResult, Mutation, CommitResult } from "./types";

const DAY_IN_MS = 24 * 60 * 60 * 1000;
type CommitOptions = { forcedHistoryBefore?: "before_restore" | null };

type Dependencies = {
	unitOfWork: CoordinatorUnitOfWork<"entries" | "versions" | "blobs" | "blobReferences" | "state" | "gc" | "maintenance">;
	blobExists: (vaultId: string, blobId: string) => Promise<boolean>;
	blobGracePeriodMs: number;
	ensureMaintenanceArmed: () => Promise<void>;
};

export type Commit = ReturnType<typeof createCommit>;

export function createCommit({
	unitOfWork,
	blobExists,
	blobGracePeriodMs,
	ensureMaintenanceArmed,
}: Dependencies) {
	return async function commit(
		author: EntryAuthor,
		input: { mutations: Mutation[] },
		options: CommitOptions = {},
	): Promise<CommitResult> {
		const upsertBlobIds = new Set<string>();
		for (const { op, blobId } of input.mutations) {
			if (op === "upsert" && blobId) upsertBlobIds.add(blobId);
		}
		const unavailableBlobIds = new Set<string>();
		await Promise.all(
			Array.from(upsertBlobIds, async (blobId) => {
				const exists = await blobExists(author.vaultId, blobId);
				if (!exists) {
					unavailableBlobIds.add(blobId);
				}
			}),
		);

		const now = Date.now();
		const versionHistoryRetentionMs =
			unitOfWork.stores.state.readVersionHistoryRetentionDays() * DAY_IN_MS;
		const result = unitOfWork.run((stores) => {
			if (stores.state.readSyncPause()) throw new SyncCoordinatorApplicationError("sync_paused");
			let broadcastCursor: number | null = null;
			const readCursor = () => {
				if (stores.state.readVaultId() !== author.vaultId)
					throw new Error("durable object vault id mismatch");
				return stores.state.currentCursor();
			};
			const results: CommitMutationBatchResult[] = [];
			let highestResponseCursor: number | null = null;
			const batch: MutationBatch = {
				author,
				blobGracePeriodMs,
				now,
				versionExpiresAt: now + versionHistoryRetentionMs,
				forcedHistoryBefore: options.forcedHistoryBefore ?? null,
				unavailableBlobIds,
				seenMutationIds: new Set(),
				nextCursor: () => (broadcastCursor ?? readCursor()) + 1,
			};

			for (const mutation of input.mutations) {
				const outcome = applyMutation(stores, mutation, batch);
				if (outcome.status === "rejected") {
					results.push(outcome);
					continue;
				}
				results.push({ ...outcome, status: "accepted" });
				highestResponseCursor = Math.max(highestResponseCursor ?? 0, outcome.cursor);
				if (outcome.status === "applied") broadcastCursor = outcome.cursor;
			}

			if (broadcastCursor !== null) {
				stores.state.saveCommit(broadcastCursor, now);
				enqueueCommitMaintenance(stores, now);
			}
			const responseCursor = highestResponseCursor ?? readCursor();
			return {
				cursor: responseCursor,
				results,
				broadcastCursor,
			} satisfies CommitResult;
		});

		// The jobs are durable. A replay or coordinator restart can also repair a lost alarm.
		if (result.results.some((item) => item.status === "accepted")) {
			await wakeCommittedMaintenance(ensureMaintenanceArmed, author.vaultId);
		}
		return result;
	};
}
