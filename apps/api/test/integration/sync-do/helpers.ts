import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect } from "vitest";

import type { SyncCoordinator } from "../../../src/deploy/targets/cloudflare-managed/worker";
import type {
	ListDeletedEntriesMessage,
	ListEntryStatesMessage,
	ListEntryVersionsMessage,
	PurgeDeletedEntriesMessage,
} from "../../../src/server/modules/sync/websocket/requests";
import type { SocketSession, V3Mutation } from "../../../src/server/engine";
import {
	apiRequest,
	initializeCoordinatorState,
	issueSyncToken,
	signUpAndCreateVault,
} from "../../helpers/api";
import { envelope } from "../../helpers/metadata-envelope";
import { transferClient } from "../../helpers/v3-client";

export async function createSyncSession(localVaultId: string) {
	const primary = await signUpAndCreateVault();
	const stub = env.SYNC_COORDINATOR.getByName(primary.vaultId);
	const session: SocketSession = {
		userId: primary.userId,
		localVaultId,
		vaultId: primary.vaultId,
		displayName: "Test user",
		sid: "sid-1",
		authExpiresAt: Number.MAX_SAFE_INTEGER,
		wantsStorageStatus: false,
		wantsPresence: false,
		presenceEntryId: null,
		presenceWatchEntryIds: [],
	};
	return { primary, stub, session };
}

export async function createAuthorizedSyncSession(localVaultId: string) {
	const fixture = await createSyncSession(localVaultId);
	const { primary, session } = fixture;
	const token = await issueSyncToken(primary.sessionCookie, primary.vaultId, localVaultId);
	return { ...fixture, session: { ...session, localVaultId: token.localVaultId }, token };
}

export async function uploadBlob(
	vaultId: string,
	syncToken: string,
	blobId: string,
	body: string,
): Promise<void> {
	await initializeCoordinatorState(vaultId);
	const payload = new TextEncoder().encode(body);
	const uploaded = await apiRequest(`/v1/vaults/${encodeURIComponent(vaultId)}/blobs/${blobId}`, {
		method: "PUT",
		headers: {
			authorization: `Bearer ${syncToken}`,
			"x-blob-size": String(payload.byteLength),
		},
		body: payload,
	});
	expect(uploaded.status).toBe(201);
}

export async function uploadBlock(
	syncToken: string,
	{
		entryId, mutationId, baseRevision, metadata = "sealed",
		body = "ciphertext-padded-to-valid-v3-block", blobId = crypto.randomUUID(), transferId = crypto.randomUUID(),
	}: {
		entryId: string; mutationId: string; baseRevision: number;
		metadata?: string; body?: string; blobId?: string; transferId?: string;
	},
): Promise<V3Mutation> {
	const raw = new TextEncoder().encode(body);
	const bytes = raw.byteLength >= 32 ? raw : new TextEncoder().encode(body.padEnd(32, "."));
	const client = transferClient(apiRequest, syncToken);
	const response = await client.begin({
		root: { kind: "block", blobId, sizeBytes: bytes.byteLength, bytes },
		transferId, mutationId, entryId, baseRevision,
	});
	expect(response.status).toBe(200);
	return {
		mutationId, entryId, transferId, baseRevision, op: "upsert",
		contentRef: { rootKind: "block", rootId: blobId },
		encryptedMetadata: envelope(metadata),
	};
}

export async function commitMutation(
	stub: DurableObjectStub<SyncCoordinator>,
	session: SocketSession,
	mutation: V3Mutation,
) {
	await initializeCoordinatorState(session.vaultId);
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
