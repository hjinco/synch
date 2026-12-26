import { testId } from "../../../../../test/helpers/uuid";
import { Hono } from "hono";
import { describe, expect, it, vi } from "bun:test";

import { registerBlobTransferRoutes } from "./routes";

function buildApp() {
	const uploadBlob = { uploadBlob: vi.fn(async () => ({ ok: true as const, blobId: testId("blob-1") })) };
	const downloadBlob = {
		downloadBlob: vi.fn(async () => new Response("ciphertext").body as ReadableStream<Uint8Array>),
	};
	const app = new Hono();
	registerBlobTransferRoutes(app, { uploadBlob, downloadBlob });
	return { app, uploadBlob, downloadBlob };
}

describe("blob transfer routes", () => {
	it.each([
		{ reason: "cross-vault traversal", vaultId: testId("vault-1"), blobId: "..%2Fvault-2%2Fsecret-blob" },
		{ reason: "a vault id containing a path separator", vaultId: "vault-1%2Fvault-2", blobId: testId("blob-1") },
		{ reason: "a non-UUID blob id", vaultId: testId("vault"), blobId: "not-a-uuid" },
	])("rejects $reason before storage access", async ({ vaultId, blobId }) => {
		const { app, downloadBlob } = buildApp();
		const response = await app.request(`/v1/vaults/${vaultId}/blobs/${blobId}`);
		expect(response.status).toBe(400);
		expect(downloadBlob.downloadBlob).not.toHaveBeenCalled();
	});

	it("passes a safe download id and bearer token to the use case", async () => {
		const { app, downloadBlob } = buildApp();
		const response = await app.request(
			`/v1/vaults/${testId("vault-1")}/blobs/550e8400-e29b-41d4-a716-446655440000`,
			{ headers: { authorization: "Bearer token" } },
		);
		expect(response.status).toBe(200);
		expect(downloadBlob.downloadBlob).toHaveBeenCalledWith({
			vaultId: testId("vault-1"),
			blobId: "550e8400-e29b-41d4-a716-446655440000",
			token: "token",
		});
	});
});
