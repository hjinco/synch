import { describe, expect, it, vi } from "vitest";

import {
	createTestCoordinatorState,
	createTestUnitOfWork,
	testSocketSession,
} from "../../../../test/helpers/coordinator";
import { createCommit } from "./commit";
import { purgeEntries } from "./purge";
import { restoreEntries } from "./restore";
import type { RestoreInput } from "./types";

const restoreInput = {
	entryId: "entry-1",
	versionId: "version-1",
	baseRevision: 2,
	op: "upsert",
	blobId: "blob-1",
	encryptedMetadata: "reencrypted-metadata",
} satisfies RestoreInput;

function createRestoreFixture(readRevision = 2, commitRevision = readRevision) {
	const state = createTestCoordinatorState({
		currentCursor: vi.fn(() => 41),
		readMutationEntry: vi.fn(() => ({
			entryId: "entry-1", revision: commitRevision, blobId: "blob-current", encryptedMetadata: "current-metadata",
			deleted: false, updatedSeq: 41, lastMutationId: null,
		})),
		readBlob: vi.fn(() => ({ blob_id: "blob-1", state: "live" as const, size_bytes: 1, delete_after: null, created_at: 1, last_uploaded_at: 1 })),
		readEntry: vi.fn(() => ({
			entry_id: "entry-1",
			revision: readRevision,
			blob_id: "blob-current",
			encrypted_metadata: "current-metadata",
			deleted: 0,
		})),
		readEntryVersion: vi.fn(() => ({
			version_id: "version-1",
			entry_id: "entry-1",
			source_revision: 1,
			op_type: "upsert" as const,
			blob_id: "blob-1",
			encrypted_metadata: "old-metadata",
			reason: "auto" as const,
			bucket_start_ms: 0,
			captured_at: 123,
			created_by_user_id: "user-2",
			created_by_local_vault_id: "local-vault-2",
		})),
	});
	const unitOfWork = createTestUnitOfWork(state);
	const commit = vi.fn(createCommit({
		unitOfWork,
		blobExists: async () => true,
		blobGracePeriodMs: 30 * 60 * 1000,
		scheduleGc: async () => null,
		scheduleSummaryFlush: async () => {},
	}));

	return { state, stores: unitOfWork.stores, commit };
}

describe("restoreEntries", () => {
	it("restores entry history with client-reencrypted metadata", async () => {
		const { state, stores, commit } = createRestoreFixture();

		await expect(restoreEntries(stores, commit, testSocketSession(), {
			restores: [restoreInput],
		})).resolves.toEqual({
			cursor: 42,
			broadcastCursor: 42,
			results: [{
				status: "accepted",
				entryId: "entry-1",
				restoredFromVersionId: "version-1",
				restoredFromRevision: 1,
				cursor: 42,
				revision: 3,
			}],
		});

		expect(state.upsertEntry).toHaveBeenCalledWith(expect.objectContaining({
			entryId: "entry-1", revision: 3, blobId: "blob-1", encryptedMetadata: "reencrypted-metadata",
		}));
		expect(state.insertEntryVersion).toHaveBeenCalledWith(expect.objectContaining({
			reason: "before_restore", sourceRevision: 2, encryptedMetadata: "current-metadata",
		}));
	});

	it("restores entry history in batches with per-entry results", async () => {
		const { state, stores, commit } = createRestoreFixture();

		await expect(restoreEntries(stores, commit, testSocketSession(), {
			restores: [
				{ ...restoreInput, baseRevision: 1, encryptedMetadata: "stale-metadata" },
				restoreInput,
			],
		})).resolves.toEqual({
			cursor: 42,
			broadcastCursor: 42,
			results: [
				{
					status: "rejected",
					entryId: "entry-1",
					versionId: "version-1",
					code: "stale_revision",
					message: "expected base revision 2 but received 1",
					expectedBaseRevision: 2,
					receivedBaseRevision: 1,
				},
				{
					status: "accepted",
					entryId: "entry-1",
					restoredFromVersionId: "version-1",
					restoredFromRevision: 1,
					cursor: 42,
					revision: 3,
				},
			],
		});

		expect(state.upsertEntry).toHaveBeenCalledOnce();
		expect(state.insertEntryVersion).toHaveBeenCalledOnce();
	});

	it.each([
		{ phase: "preparation", readRevision: 3, commitCalls: 0 },
		{ phase: "commit", readRevision: 2, commitCalls: 1 },
	])("preserves revision details when $phase rejects a restore", async ({ readRevision, commitCalls }) => {
		const { state, stores, commit } = createRestoreFixture(readRevision, 3);

		await expect(restoreEntries(stores, commit, testSocketSession(), {
			restores: [restoreInput],
		})).resolves.toMatchObject({
			broadcastCursor: null,
			results: [{
				status: "rejected",
				entryId: "entry-1",
				versionId: "version-1",
				code: "stale_revision",
				expectedBaseRevision: 3,
				receivedBaseRevision: 2,
			}],
		});
		expect(commit).toHaveBeenCalledTimes(commitCalls);
		expect(state.upsertEntry).not.toHaveBeenCalled();
	});

	it("rejects restores when the client payload does not match the version", async () => {
		const { stores, commit } = createRestoreFixture();

		await expect(restoreEntries(stores, commit, testSocketSession(), {
			restores: [{ ...restoreInput, op: "delete", blobId: null }],
		})).resolves.toMatchObject({
			broadcastCursor: null,
			results: [{
				status: "rejected",
				entryId: "entry-1",
				versionId: "version-1",
				code: "version_mismatch",
				message: "restore payload does not match the requested version",
			}],
		});
		expect(commit).not.toHaveBeenCalled();
	});
});

it("blocks entry purge while paused", async () => {
	const state = createTestCoordinatorState({
		readSyncPause: vi.fn(() => ({ pausedAt: 1, reason: "manual: stop" })),
	});
	const collectPurgedBlobs = vi.fn(async () => {});

	await expect(purgeEntries(createTestUnitOfWork(state), collectPurgedBlobs, testSocketSession(), {
		entries: [{ entryId: "deleted-entry", revision: 1 }],
	})).rejects.toMatchObject({ code: "sync_paused" });

	expect(state.readMutationEntry).not.toHaveBeenCalled();
	expect(collectPurgedBlobs).not.toHaveBeenCalled();
});
