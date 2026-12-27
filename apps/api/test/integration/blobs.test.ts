import { testId } from "../helpers/uuid";
import { runInDurableObject } from "@synch/cloudflare-test/worker";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "bun:test";

import { getSubscriptionPlanPolicy } from "../../src/server/modules/subscription/policy";
import {
	apiRequest,
	initializeCoordinatorState,
	issueSyncToken,
	signUpAndCreateVault,
} from "../helpers/api";

describe("blob integration", () => {
	it("rejects blob uploads before the vault sync state is initialized", async () => {
		const primary = await signUpAndCreateVault();
		const token = await issueSyncToken(
			primary.sessionCookie,
			primary.vaultId,
			testId("blob-before-state-device"),
		);
		const blobId = crypto.randomUUID();
		const payload = new TextEncoder().encode("blob before state");

		const rejected = await apiRequest(
			`/v1/vaults/${encodeURIComponent(primary.vaultId)}/blobs/${blobId}`,
			{
				method: "PUT",
				headers: {
					authorization: `Bearer ${token.token}`,
					"x-blob-size": String(payload.byteLength),
				},
				body: payload,
			},
		);

		expect(rejected.status).toBe(409);
	});

	it("round-trips a blob whose body matches its declared size", async () => {
		const primary = await signUpAndCreateVault();
		const token = await issueSyncToken(primary.sessionCookie, primary.vaultId, testId("blob-device"));
		await initializeCoordinatorState(primary.vaultId);
		const blobId = crypto.randomUUID();
		const payload = new TextEncoder().encode("blob bytes from bun");

		const uploaded = await apiRequest(`/v1/vaults/${encodeURIComponent(primary.vaultId)}/blobs/${blobId}`, {
			method: "PUT",
			headers: {
				authorization: `Bearer ${token.token}`,
				"x-blob-size": String(payload.byteLength),
			},
			body: payload,
		});
		expect(uploaded.status).toBe(201);

		const downloaded = await apiRequest(`/v1/vaults/${encodeURIComponent(primary.vaultId)}/blobs/${blobId}`, {
			headers: {
				authorization: `Bearer ${token.token}`,
			},
		});
		expect(downloaded.status).toBe(200);
		expect(new Uint8Array(await downloaded.arrayBuffer())).toEqual(payload);

		const missing = await apiRequest(`/v1/vaults/${encodeURIComponent(primary.vaultId)}/blobs/${testId("missing-blob")}`, {
			headers: {
				authorization: `Bearer ${token.token}`,
			},
		});
		expect(missing.status).toBe(404);
	});

	it("rejects uploads that would exceed the vault storage quota", async () => {
		const primary = await signUpAndCreateVault();
		const storageLimitBytes = 1_000_000_000;
		await initializeCoordinatorState(primary.vaultId, {
			storageLimitBytes,
		});
		const token = await issueSyncToken(primary.sessionCookie, primary.vaultId, testId("quota-device"));
		const firstBlobId = crypto.randomUUID();
		const firstPayload = new TextEncoder().encode("1234");

		const firstUpload = await apiRequest(
			`/v1/vaults/${encodeURIComponent(primary.vaultId)}/blobs/${firstBlobId}`,
			{
				method: "PUT",
				headers: {
					authorization: `Bearer ${token.token}`,
					"x-blob-size": String(firstPayload.byteLength),
				},
				body: firstPayload,
			},
		);
		expect(firstUpload.status).toBe(201);

		const stub = env.SYNC_COORDINATOR.getByName(primary.vaultId);
		await runInDurableObject(stub, async (_instance, state) => {
			state.storage.sql.exec(
				"UPDATE coordinator_state SET storage_used_bytes = ? WHERE id = 1",
				storageLimitBytes - 1,
			);
		});

		const secondBlobId = crypto.randomUUID();
		const secondPayload = new TextEncoder().encode("12");
		const rejected = await apiRequest(
			`/v1/vaults/${encodeURIComponent(primary.vaultId)}/blobs/${secondBlobId}`,
			{
				method: "PUT",
				headers: {
					authorization: `Bearer ${token.token}`,
					"x-blob-size": String(secondPayload.byteLength),
				},
				body: secondPayload,
			},
		);
		expect(rejected.status).toBe(413);

		const missing = await apiRequest(
			`/v1/vaults/${encodeURIComponent(primary.vaultId)}/blobs/${secondBlobId}`,
			{
				headers: {
					authorization: `Bearer ${token.token}`,
				},
			},
		);
		expect(missing.status).toBe(404);
	});

	it("accepts a file over 3 MB within the free plan storage quota", async () => {
		const primary = await signUpAndCreateVault();
		const freePolicy = getSubscriptionPlanPolicy("free");
		await initializeCoordinatorState(primary.vaultId, freePolicy.limits);
		const token = await issueSyncToken(primary.sessionCookie, primary.vaultId, testId("size-limit-device"));
		const blobId = crypto.randomUUID();
		const payload = new Uint8Array(3_000_001);

		const uploaded = await apiRequest(`/v1/vaults/${encodeURIComponent(primary.vaultId)}/blobs/${blobId}`, {
			method: "PUT",
			headers: {
				authorization: `Bearer ${token.token}`,
				"x-blob-size": String(payload.byteLength),
			},
			body: payload,
		});

		expect(uploaded.status).toBe(201);
		expect((await env.SYNC_BLOBS.head(primary.vaultId + "/" + blobId))?.size).toBe(payload.byteLength);
	});

	it("rejects an oversized body without consuming the whole stream", async () => {
		const primary = await signUpAndCreateVault();
		const token = await issueSyncToken(primary.sessionCookie, primary.vaultId, testId("local-vault-oversize"));
		await initializeCoordinatorState(primary.vaultId);
		const blobId = crypto.randomUUID();

		// Declares 1 byte, but streams far more. The native fixed-length stream
		// should stop the source shortly after the declared length.
		let bytesProduced = 0;
		const cancel = vi.fn();
		const oversizedBody = new ReadableStream<Uint8Array>({
			cancel,
			pull(controller) {
				if (bytesProduced >= 10 * 1024 * 1024) {
					controller.close();
					return;
				}
				const chunk = new Uint8Array(64 * 1024);
				bytesProduced += chunk.byteLength;
				controller.enqueue(chunk);
			},
		});

		const uploaded = await apiRequest(`/v1/vaults/${primary.vaultId}/blobs/${blobId}`, {
			method: "PUT",
			headers: {
				authorization: `Bearer ${token.token}`,
				"x-blob-size": "1",
			},
			body: oversizedBody,
			// @ts-expect-error required by undici/workerd for streaming request bodies
			duplex: "half",
		});

		expect(uploaded.status).toBe(400);
		expect(await uploaded.json()).toMatchObject({ error: "size_mismatch" });
		await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));
		expect(await env.SYNC_BLOBS.head(primary.vaultId + "/" + blobId)).toBeNull();
		expect(bytesProduced).toBeLessThan(1024 * 1024);
	});

	it("rejects uploads whose declared size does not match R2's stored size", async () => {
		const primary = await signUpAndCreateVault();
		await initializeCoordinatorState(primary.vaultId);
		const token = await issueSyncToken(primary.sessionCookie, primary.vaultId, testId("size-device"));
		const blobId = crypto.randomUUID();
		const payload = new TextEncoder().encode("actual bytes");

		const uploaded = await apiRequest(`/v1/vaults/${encodeURIComponent(primary.vaultId)}/blobs/${blobId}`, {
			method: "PUT",
			headers: {
				authorization: `Bearer ${token.token}`,
				"x-blob-size": String(payload.byteLength + 1),
			},
			body: payload,
		});
		expect(uploaded.status).toBe(400);
		expect(await uploaded.json()).toMatchObject({ error: "size_mismatch" });
		expect(await env.SYNC_BLOBS.head(primary.vaultId + "/" + blobId)).toBeNull();

		const missing = await apiRequest(`/v1/vaults/${encodeURIComponent(primary.vaultId)}/blobs/${blobId}`, {
			headers: {
				authorization: `Bearer ${token.token}`,
			},
		});
		expect(missing.status).toBe(404);
		// The reservation retains the declared size so the same ID can retry the complete body.
		const complete = new TextEncoder().encode("actual bytes!");
		const retry = await apiRequest(`/v1/vaults/${primary.vaultId}/blobs/${blobId}`, {
			method: "PUT",
			headers: { authorization: `Bearer ${token.token}`, "x-blob-size": String(complete.byteLength) },
			body: complete,
		});
		expect(retry.status).toBe(201);
		const stored = await env.SYNC_BLOBS.get(primary.vaultId + "/" + blobId);
		expect(new Uint8Array(await stored!.arrayBuffer())).toEqual(complete);
	});
});
