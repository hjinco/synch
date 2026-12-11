import type { RestoreSource } from "./projections";
import type { Mutation, RestoreInput, RestoreEntryVersionBatchResult } from "./types";
import { isRestorePayloadCompatible } from "./entry-policy";

type RejectedRestore = Extract<RestoreEntryVersionBatchResult, { status: "rejected" }>;
type PreparedRestore =
	| RejectedRestore
	| {
			status: "ready";
			entryId: string;
			versionId: string;
			sourceRevision: number;
			mutation: Omit<Mutation, "mutationId">;
	  };

export function decideRestore(
	restore: RestoreInput,
	current: { revision: number } | null,
	target: RestoreSource | null,
	now: number,
): PreparedRestore {
	const { entryId, versionId, baseRevision, op, blobId, encryptedMetadata } = restore;
	if (!current) return rejectedRestore(restore, "not_found", "entry not found");

	if (!target || target.expiresAt <= now) {
		return rejectedRestore(restore, "not_found", "requested version was not found");
	}

	if (current.revision !== baseRevision) {
		return {
			status: "rejected",
			entryId,
			versionId,
			code: "stale_revision",
			message: `expected base revision ${current.revision} but received ${baseRevision}`,
			expectedBaseRevision: current.revision,
			receivedBaseRevision: baseRevision,
		};
	}
	if (
		!isRestorePayloadCompatible({
			targetOp: target.op,
			targetBlobId: target.blobId,
			restoreOp: op,
			restoreBlobId: blobId,
		})
	) {
		return rejectedRestore(
			restore,
			"version_mismatch",
			"restore payload does not match the requested version",
		);
	}
	return {
		status: "ready",
		entryId,
		versionId,
		sourceRevision: target.sourceRevision,
		mutation: { entryId, baseRevision, op, blobId, encryptedMetadata },
	};
}

export function rejectedRestore(
	restore: Pick<RestoreInput, "entryId" | "versionId">,
	code: string,
	message: string,
): RejectedRestore {
	return {
		status: "rejected",
		entryId: restore.entryId,
		versionId: restore.versionId,
		code,
		message,
	};
}
