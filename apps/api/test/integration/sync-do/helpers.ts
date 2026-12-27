import { runInDurableObject } from "@synch/cloudflare-test/worker";
import { env } from "cloudflare:workers";
import { expect } from "bun:test";

import type { SyncCoordinator } from "../../../src/deploy/targets/cloudflare-managed/worker";
import type { CommitMutationPayload } from "../../../src/server/modules/sync";
import type {
	ListDeletedEntriesMessage,
	ListEntryStatesMessage,
	ListEntryVersionsMessage,
	PurgeDeletedEntriesMessage,
	RestoreEntryVersionMessage,
} from "../../../src/server/modules/sync/websocket/requests";
import type { SocketSession } from "../../../src/server/engine";
import {
	blobApi,
	expectStatus,
	initializeCoordinatorState,
	issueSyncToken,
	signUpAndCreateVault,
} from "../../helpers/cloudflare/api";
import { testSession } from "../../helpers/coordinator/socket-session";

export async function createSyncSession(localVaultId: string) {
	const primary = await signUpAndCreateVault();
	const stub = env.SYNC_COORDINATOR.getByName(primary.vaultId);
	const session = testSession({ userId: primary.userId, vaultId: primary.vaultId, localVaultId, displayName: "Test user" });
	return { primary, stub, session };
}

export async function createAuthorizedSyncSession(localVaultId: string) {
	const fixture = await createSyncSession(localVaultId);
	const { sessionCookie, vaultId } = fixture.primary;
	const { token } = await issueSyncToken(sessionCookie, vaultId, localVaultId);
	return { ...fixture, token, blobs: blobApi(vaultId, token) };
}

export async function createStagedSyncSession(localVaultId: string, body = "ciphertext") {
	const fixture = await createAuthorizedSyncSession(localVaultId);
	const blobId = crypto.randomUUID();
	await initializeCoordinatorState(fixture.primary.vaultId);
	await expectStatus(fixture.blobs.put(blobId, body), 201);
	return { ...fixture, blobId };
}

export async function commitMutation(
	stub: DurableObjectStub<SyncCoordinator>,
	session: SocketSession,
	mutation: CommitMutationPayload,
) {
	const result = await runInDurableObject(stub, (coordinator) =>
		coordinator.commitMutations(session, {
			type: "commit_mutations",
			requestId: `request-${mutation.mutationId}`,
			mutations: [mutation],
		}),
	);
	expect(result.message.results).toMatchObject([{ status: "accepted", mutationId: mutation.mutationId }]);
}

export function listEntryStates(
	stub: DurableObjectStub<SyncCoordinator>,
	session: SocketSession,
	input: Omit<ListEntryStatesMessage, "type" | "requestId">,
) {
	return runInDurableObject(stub, (coordinator) =>
		coordinator.listEntryStates(session, {
			type: "list_entry_states",
			requestId: `request-entry-states-${input.sinceCursor}`,
			...input,
		}),
	);
}

export function listEntryVersions(
	stub: DurableObjectStub<SyncCoordinator>,
	session: SocketSession,
	input: Omit<ListEntryVersionsMessage, "type" | "requestId">,
) {
	return runInDurableObject(stub, (coordinator) =>
		coordinator.listEntryVersions(session, {
			type: "list_entry_versions",
			requestId: `request-history-${input.entryId}`,
			...input,
		}),
	);
}

export function listDeletedEntries(
	stub: DurableObjectStub<SyncCoordinator>,
	session: SocketSession,
	input: Omit<ListDeletedEntriesMessage, "type" | "requestId">,
) {
	return runInDurableObject(stub, (coordinator) =>
		coordinator.listDeletedEntries(session, {
			type: "list_deleted_entries",
			requestId: "request-deleted-entries",
			...input,
		}),
	);
}

export function restoreEntryVersion(
	stub: DurableObjectStub<SyncCoordinator>,
	session: SocketSession,
	input: Omit<RestoreEntryVersionMessage, "type" | "requestId">,
) {
	return runInDurableObject(stub, (coordinator) =>
		coordinator.restoreEntryVersion(session, {
			type: "restore_entry_version",
			requestId: `request-restore-${input.entryId}-${input.versionId}`,
			...input,
		}),
	);
}

export function purgeDeletedEntries(
	stub: DurableObjectStub<SyncCoordinator>,
	session: SocketSession,
	entries: PurgeDeletedEntriesMessage["entries"],
) {
	return runInDurableObject(stub, (coordinator) =>
		coordinator.purgeDeletedEntries(session, {
			type: "purge_deleted_entries",
			requestId: "request-purge-deleted-entries",
			entries,
		}),
	);
}
