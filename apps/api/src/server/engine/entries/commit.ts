import { SyncCoordinatorApplicationError } from "../errors";
import type { CoordinatorUnitOfWork } from "../storage/unit-of-work";
import type { SocketSession } from "../connections/session";
import { applyMutation, type MutationBatch } from "./apply-mutation";
import type { CommitMutationBatchResult, Mutation, CommitResult } from "./types";

const DAY_IN_MS = 24 * 60 * 60 * 1000;
type CommitOptions = { forcedHistoryBefore?: "before_restore" | null };

type Dependencies = {
	unitOfWork: CoordinatorUnitOfWork<"entries" | "versions" | "blobs" | "blobReferences" | "state">;
	blobExists: (vaultId: string, blobId: string) => Promise<boolean>;
	blobGracePeriodMs: number;
	scheduleGc: () => Promise<number | null>;
	scheduleSummaryFlush: () => Promise<void>;
};

export type Commit = ReturnType<typeof createCommit>;

export function createCommit({
	unitOfWork,
	blobExists,
	blobGracePeriodMs,
	scheduleGc,
	scheduleSummaryFlush,
}: Dependencies) {
	return async function commit(
		session: SocketSession,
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
				const exists = await blobExists(session.vaultId, blobId);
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
				if (stores.state.readVaultId() !== session.vaultId)
					throw new Error("durable object vault id mismatch");
				return stores.state.currentCursor();
			};
			const results: CommitMutationBatchResult[] = [];
			let highestResponseCursor: number | null = null;
			const batch: MutationBatch = {
				session,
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

			if (broadcastCursor !== null) stores.state.saveCommit(broadcastCursor, now);
			const responseCursor = highestResponseCursor ?? readCursor();
			return {
				cursor: responseCursor,
				results,
				broadcastCursor,
			} satisfies CommitResult;
		});

		if (result.broadcastCursor !== null) {
			await scheduleGc();
			await scheduleSummaryFlush();
		}
		return result;
	};
}
