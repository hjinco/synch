import { testId } from "../../../../../test/helpers/uuid";
import { describe, expect, it, vi } from "vitest";

import { VaultAccessError } from "../../../engine";
import { SyncAccessApplicationError } from "../access/errors";
import { BLOB_SIZE_HEADER } from "../../../platform/http/blob-size";
import { createCoordinatorApp, type CoordinatorHttpServices } from "./routes";

function unused(): never {
	throw new Error("unexpected coordinator use case call");
}

function appWithBlobError(error: Error) {
	const services = {
		repairSyncState: unused,
		readSyncPause: unused,
		setSyncPause: unused,
		stageBlob: vi.fn(async () => {
			throw error;
		}),
		abortStagedBlob: unused,
		canReadBlob: vi.fn(async () => { throw error; }),
		applyVaultPolicy: unused,
		purgeVault: unused,
		prepareSocketSession: unused,
		completeSocketOpen: unused,
		assertSessionAccess: unused,
	} satisfies CoordinatorHttpServices;
	return {
		app: createCoordinatorApp({
			services,
			socketHandshake: { openSocket: unused },
		}),
		services,
	};
}

describe("coordinator HTTP routes", () => {
	it.each([
		[new VaultAccessError(403, "vault_access_denied", "revoked"), 403, "forbidden"],
		[new VaultAccessError(403, "sharing_suspended", "disabled"), 403, "forbidden"],
		[new VaultAccessError(503, "sync_paused", "repair"), 503, "sync_paused"],
	] as const)("preserves the HTTP error when access changes during a wait (%s)", async (error, status, code) => {
		const { app, services } = appWithBlobError(error);
		const response = await app.request(`/internal/v1/vaults/${testId("vault-1")}/blobs/${testId("blob-1")}`, {
			headers: { authorization: "Bearer token" },
		});

		expect(services.canReadBlob).toHaveBeenCalledWith(testId("vault-1"), testId("blob-1"), "token");
		expect(response.status).toBe(status);
		await expect(response.json()).resolves.toMatchObject({ error: code });
	});

	it("maps a missing sync token on blob stage to 401 unauthorized", async () => {
		const { app, services } = appWithBlobError(
			new SyncAccessApplicationError("missing_token"),
		);
		const response = await app.request(
			`/internal/v1/vaults/${testId("vault-1")}/blobs/${testId("blob-1")}/stage`,
			{
				method: "PUT",
				headers: { [BLOB_SIZE_HEADER]: "42" },
			},
		);

		expect(response.status).toBe(401);
		await expect(response.json()).resolves.toMatchObject({ error: "unauthorized" });
		expect(services.stageBlob).toHaveBeenCalledWith(null, testId("vault-1"), testId("blob-1"), 42);
	});

	it("maps a vault mismatch on blob stage to 403 forbidden", async () => {
		const { app } = appWithBlobError(new SyncAccessApplicationError("vault_mismatch"));
		const response = await app.request(
			`/internal/v1/vaults/${testId("vault-1")}/blobs/${testId("blob-1")}/stage`,
			{
				method: "PUT",
				headers: { [BLOB_SIZE_HEADER]: "42" },
			},
		);

		expect(response.status).toBe(403);
		await expect(response.json()).resolves.toMatchObject({ error: "forbidden" });
	});
});
