import { env, exports as workerExports } from "cloudflare:workers";
import { runInDurableObject } from "@synch/cloudflare-test/worker";

import { encodeId } from "../../../src/server/db/do/uuid";
import type { ManagedEnv } from "../../../src/deploy/targets/cloudflare-managed/config";
import { createManagedApp } from "../../../src/deploy/targets/cloudflare-managed/worker";
import { createCommunityApp } from "../../../src/deploy/targets/cloudflare-community/worker";
import { createApiRequest, createTestApiClient, uniqueId, type TestAccount } from "../api-client";

export {
	DEFAULT_VAULT_WRAPPER,
	cookieHeader,
	createTestApiClient,
	expectStatus,
	postJson,
	readJson,
	uniqueId,
} from "../api-client";

type CoordinatorStateLimits = {
	storageLimitBytes?: number;
	versionHistoryRetentionDays?: number;
};

export async function initializeCoordinatorState(
	vaultId: string,
	{ storageLimitBytes = 1_000_000_000, versionHistoryRetentionDays = 1 }: CoordinatorStateLimits = {},
): Promise<void> {
	const stub = env.SYNC_COORDINATOR.getByName(vaultId);
	await runInDurableObject(stub, async (_instance, state) => {
		state.storage.sql.exec(
			`
			INSERT INTO coordinator_state (
				id,
				vault_id,
				storage_limit_bytes,
				version_history_retention_days
			)
			VALUES (1, ?, ?, ?)
			ON CONFLICT(id) DO UPDATE SET
				vault_id = excluded.vault_id,
				storage_limit_bytes = excluded.storage_limit_bytes,
				version_history_retention_days = excluded.version_history_retention_days
			`,
			encodeId(vaultId),
			storageLimitBytes,
			versionHistoryRetentionDays,
		);
	});
}

const TEST_ORIGIN = process.env.BETTER_AUTH_URL;
export const apiRequest = createApiRequest(TEST_ORIGIN, (request) => workerExports.default.fetch(request));
const { asUser, createVault, issueSyncToken } = createTestApiClient(apiRequest);
export { asUser, issueSyncToken };

// Use the deployed Worker by default. Only tests overriding bindings need an app factory.
export function apiRequestFor(bindings: ManagedEnv & { target?: "community" | "managed" }) {
	const createApp = bindings.target === "community" ? createCommunityApp : createManagedApp;
	return createApiRequest(TEST_ORIGIN, async request => createApp(bindings, request).fetch(request));
}

export function bearerAuthorization(cookie: string) {
	const token = /better-auth\.session_token=([^;]+)/.exec(cookie)?.[1];
	if (!token) throw new Error("Missing session token in cookie");
	return `Bearer ${token}`;
}

export function blobApi(vaultId: string, token: string) {
	const path = (blobId: string) => `/v1/vaults/${vaultId}/blobs/${blobId}`;
	const authorization = `Bearer ${token}`;
	return {
		get: (blobId: string) => apiRequest(path(blobId), { headers: { authorization } }),
		put(blobId: string, body: string | Uint8Array<ArrayBuffer>, declaredSize?: number) {
			const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
			return apiRequest(path(blobId), {
				method: "PUT",
				headers: { authorization, "x-blob-size": String(declaredSize ?? bytes.byteLength) },
				body: bytes,
			});
		},
	};
}

export async function signUpAccount({
	email = `${uniqueId("sync-e2e")}@test.invalid`,
	password = "supersecret123",
	name = "Synch Test",
}: Partial<TestAccount> = {}) {
	// Fixture accounts sign up on the self-hosted profile. Vault and token requests use the Worker.
	const request = apiRequestFor({ ...env, target: "community", AUTH_ALLOWED_EMAILS: email });
	return createTestApiClient(request).signUpAccount({ email, password, name });
}

export async function signUpAndCreateVault(vaultName?: string) {
	return createVault(await signUpAccount(), vaultName);
}
