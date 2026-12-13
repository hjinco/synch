import { withCommitReferences, type CommitReferenceDependencies } from "../blobs/references";
import type { ReportError } from "../ports/runtime";
import type { EntrySession } from "../ports/session";
import type { CoordinatorUnitOfWork } from "../ports/unit-of-work";
import { enqueueCommitMaintenance, wakeCommittedMaintenance } from "../maintenance/jobs";
import {
	decideNewEntryMutation,
	rejectStaleMutation,
	resolveMutationReplay,
	type EntryMutationDecision,
} from "../../domain/replication/entry-policy";
import type { MutationOrigin } from "../../domain/replication/history-policy";
import { persistMutation } from "./persist-mutation";
import type { CommitMutationBatchResult, Mutation, CommitResult } from "../../domain/replication/types";

const DAY_IN_MS = 24 * 60 * 60 * 1000;

type Dependencies = CommitReferenceDependencies & {
	requireSessionAccess: (session: EntrySession) => void;
	unitOfWork: CoordinatorUnitOfWork<"entries" | "versions" | "blobs" | "blobReferences" | "state" | "maintenance">;
	now: () => number;
	newId: () => string;
	reportError: ReportError;
	ensureMaintenanceArmed: () => Promise<void>;
};

export type Commit = ReturnType<typeof createCommit>;

export function createCommit({
	unitOfWork,
	requireSessionAccess,
	now: readTime,
	newId,
	reportError,
	ensureMaintenanceArmed,
	...references
}: Dependencies) {
	return async function commit(
		author: EntrySession,
		input: { mutations: Mutation[] },
		origin: MutationOrigin = "edit",
	): Promise<CommitResult> {
		const result = await withCommitReferences(references, author.vaultId, input.mutations, (checkReference) => {
			const now = readTime();
			return unitOfWork.run((stores) => {
				// Access or the repair pause may have changed during object preflight.
				requireSessionAccess(author);
				if (stores.state.readVaultId() !== author.vaultId) throw new Error("durable object vault id mismatch");
				const initialCursor = stores.state.currentCursor();
				const versionExpiresAt = now + stores.state.readVersionHistoryRetentionDays() * DAY_IN_MS;
				const seen = new Set<string>();
				const results: CommitMutationBatchResult[] = [];
				let broadcastCursor: number | null = null;
				let gcAt: number | null = null;
				let highestResponseCursor: number | null = null;
				for (const raw of input.mutations) {
					const mutation = { ...raw, mutationId: raw.mutationId.trim() };
					const duplicate = seen.has(mutation.mutationId);
					seen.add(mutation.mutationId);
					const current = duplicate ? null : stores.entries.readEntry(mutation.entryId);
					const decision: EntryMutationDecision =
						resolveMutationReplay(mutation, current, duplicate) ??
						rejectStaleMutation(mutation, current) ??
						decideNewEntryMutation({
							mutation,
							current,
							blob: checkReference(mutation, stores, now),
							cursor: broadcastCursor ?? initialCursor,
							author,
							now,
							versionExpiresAt,
							origin,
						});
					if (decision.status === "rejected") {
						results.push(decision);
						continue;
					}
					if (decision.status === "apply") {
						const deadline = persistMutation(stores, decision, newId);
						if (deadline !== null) gcAt = Math.min(gcAt ?? deadline, deadline);
						broadcastCursor = decision.result.cursor;
					}
					results.push(decision.result);
					highestResponseCursor = Math.max(highestResponseCursor ?? 0, decision.result.cursor);
				}

				if (broadcastCursor !== null) {
					stores.state.saveCommit(broadcastCursor, now);
					enqueueCommitMaintenance(stores, now, gcAt);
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
