import type { BlobOperationLocks } from "../blobs/operation-locks";
import type { BlobStore } from "../ports/blob-store";
import type { ReportError } from "../ports/runtime";
import { SyncCoordinatorApplicationError } from "../errors";
import type { CoordinatorUnitOfWork } from "../ports/unit-of-work";
import { enqueueCommitMaintenance, wakeCommittedMaintenance } from "../maintenance/jobs";
import {
	decideNewEntryMutation,
	resolveMutationRevision,
	type EntryMutationDecision,
} from "../../domain/replication/entry-policy";
import { persistMutation } from "./persist-mutation";
import type { EntryAuthor, CommitMutationBatchResult, Mutation, CommitResult } from "../../domain/replication/types";

const DAY_IN_MS = 24 * 60 * 60 * 1000;
type CommitOptions = { forcedHistoryBefore?: "before_restore" | null };

type Dependencies = {
	blobLocks: BlobOperationLocks;
	unitOfWork: CoordinatorUnitOfWork<"entries" | "versions" | "blobs" | "blobReferences" | "state" | "gc" | "maintenance">;
	blobExists: (vaultId: string, blobId: string) => Promise<boolean>;
	now: () => number;
	newId: () => string;
	reportError: ReportError;
	ensureMaintenanceArmed: () => Promise<void>;
};

export type Commit = ReturnType<typeof createCommit>;

export function createCommit({
	unitOfWork,
	blobLocks,
	blobExists,
	now: readTime,
	newId,
	reportError,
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
		const result = await blobLocks.run(upsertBlobIds, async () => {
			const unavailableBlobIds = new Set<string>();
			await Promise.all(
				Array.from(upsertBlobIds, async (blobId) => {
					const exists = await blobExists(author.vaultId, blobId);
					if (!exists) {
						unavailableBlobIds.add(blobId);
					}
				}),
			);

			const now = readTime();
			return unitOfWork.run((stores) => {
				if (stores.state.readSyncPause()) throw new SyncCoordinatorApplicationError("sync_paused");
				if (stores.state.readVaultId() !== author.vaultId) throw new Error("durable object vault id mismatch");
				const initialCursor = stores.state.currentCursor();
				const versionExpiresAt = now + stores.state.readVersionHistoryRetentionDays() * DAY_IN_MS;
				const seen = new Set<string>();
				const results: CommitMutationBatchResult[] = [];
				let broadcastCursor: number | null = null;
				let highestResponseCursor: number | null = null;
				for (const raw of input.mutations) {
					const mutation = { ...raw, mutationId: raw.mutationId.trim() };
					const duplicate = seen.has(mutation.mutationId);
					seen.add(mutation.mutationId);
					const current = duplicate ? null : stores.entries.readEntry(mutation.entryId);
					const decision: EntryMutationDecision =
						resolveMutationRevision(mutation, current, duplicate) ??
						decideNewEntryMutation({
							mutation,
							current,
							blob: readBlobAvailability(mutation, unavailableBlobIds, stores.blobs),
							cursor: broadcastCursor ?? initialCursor,
							author,
							now,
							versionExpiresAt,
							forcedHistoryBefore: options.forcedHistoryBefore ?? null,
						});
					if (decision.status === "rejected") {
						results.push(decision);
						continue;
					}
					if (decision.status === "apply") {
						persistMutation(stores, decision, newId);
						broadcastCursor = decision.result.cursor;
					}
					results.push(decision.result);
					highestResponseCursor = Math.max(highestResponseCursor ?? 0, decision.result.cursor);
				}

				if (broadcastCursor !== null) {
					stores.state.saveCommit(broadcastCursor, now);
					enqueueCommitMaintenance(stores, now);
				}
				const responseCursor = highestResponseCursor ?? initialCursor;
				return {
					cursor: responseCursor,
					results,
					broadcastCursor,
				} satisfies CommitResult;
			});
		});

		// The jobs are durable. A replay or coordinator restart can also repair a lost alarm.
		if (result.results.some((item) => item.status === "accepted")) {
			await wakeCommittedMaintenance(ensureMaintenanceArmed, author.vaultId, reportError);
		}
		return result;
	};
}

function readBlobAvailability(mutation: Mutation, unavailable: ReadonlySet<string>, blobs: BlobStore) {
	if (mutation.op === "delete" || !mutation.blobId) return "available";
	if (unavailable.has(mutation.blobId)) return "missing_object";
	return blobs.readBlob(mutation.blobId) ? "available" : "missing_row";
}
