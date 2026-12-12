import { env, exports as workerExports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";

import { encodeId } from "../../src/server/db/do/uuid";
import { createCommunityApp } from "../../src/deploy/targets/cloudflare-community/worker";
import { createApiRequest, createTestApiClient, uniqueId, type TestAccount } from "./api-client";

export { DEFAULT_VAULT_WRAPPER, extractCookieHeader, uniqueId } from "./api-client";

type JsonRequestResult<T> = {
	response: Response;
	json: T | null;
	text: string;
};

type CoordinatorStateLimits = {
	storageLimitBytes?: number;
	maxFileSizeBytes?: number;
	versionHistoryRetentionDays?: number;
};

const DEFAULT_COORDINATOR_STATE_LIMITS = {
	storageLimitBytes: 1_000_000_000,
	maxFileSizeBytes: 10_000_000,
	versionHistoryRetentionDays: 1,
};

export async function initializeCoordinatorState(
	vaultId: string,
	limits: CoordinatorStateLimits = {},
): Promise<void> {
	const resolvedLimits = {
		...DEFAULT_COORDINATOR_STATE_LIMITS,
		...limits,
	};
	const stub = env.SYNC_COORDINATOR.getByName(vaultId);
	await runInDurableObject(stub, async (_instance, state) => {
		state.storage.sql.exec(
			`
			INSERT INTO coordinator_state (
				id,
				vault_id,
				storage_limit_bytes,
				max_file_size_bytes,
				version_history_retention_days
			)
			VALUES (1, ?, ?, ?, ?)
			ON CONFLICT(id) DO UPDATE SET
				vault_id = excluded.vault_id,
				storage_limit_bytes = excluded.storage_limit_bytes,
				max_file_size_bytes = excluded.max_file_size_bytes,
				version_history_retention_days = excluded.version_history_retention_days
			`,
			encodeId(vaultId),
			resolvedLimits.storageLimitBytes,
			resolvedLimits.maxFileSizeBytes,
			resolvedLimits.versionHistoryRetentionDays,
		);
	});
}

const TEST_ORIGIN = process.env.BETTER_AUTH_URL;
export const apiRequest = createApiRequest(TEST_ORIGIN, (request) => workerExports.default.fetch(request));
const client = createTestApiClient(apiRequest);
export const issueSyncToken = client.issueSyncToken.bind(client);

export async function jsonRequest<T = unknown>(
	path: string,
	init: RequestInit = {},
): Promise<JsonRequestResult<T>> {
	const response = await apiRequest(path, init);
	const text = await response.text();

	return {
		response,
		text,
		json: parseJson<T>(text),
	};
}

export async function signUpAccount({
	email = `${uniqueId("sync-e2e")}@test.invalid`,
	password = "supersecret123",
	name = "Synch Vitest",
}: Partial<TestAccount> = {}) {
	// Fixture accounts sign up on the self-hosted profile. Vault and token requests use the Worker.
	const accountEnv = { ...env, AUTH_ALLOWED_EMAILS: email };
	const request = createApiRequest(TEST_ORIGIN, async (req) => createCommunityApp(accountEnv, req).fetch(req));
	return createTestApiClient(request).signUpAccount({ email, password, name });
}

export async function signUpAndCreateVault(vaultName?: string) {
	return client.createVault(await signUpAccount(), vaultName);
}

function parseJson<T>(text: string): T | null {
	if (!text) {
		return null;
	}

	try {
		return JSON.parse(text) as T;
	} catch {
		return null;
	}
}
