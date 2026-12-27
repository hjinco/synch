import { runInDurableObject } from "@synch/cloudflare-test/worker";
import { describe, expect, it, vi } from "bun:test";
import { env } from "cloudflare:workers";
import { getSubscriptionPlanPolicy } from "../../../src/server/modules/subscription/policy";
import { apiRequest, blobApi, expectStatus, initializeCoordinatorState, issueSyncToken, readJson, signUpAndCreateVault } from "../../helpers/cloudflare/api";
import { testId } from "../../helpers/uuid";

async function blobFixture() {
	const { sessionCookie, vaultId } = await signUpAndCreateVault();
	const { token } = await issueSyncToken(sessionCookie, vaultId, testId("blob-device"));
	const blobId = crypto.randomUUID();
	return { vaultId, token, blobId, blobs: blobApi(vaultId, token), key: `${vaultId}/${blobId}` };
}

describe("blob integration", () => {
	it("rejects blob uploads before the vault sync state is initialized", async () => {
		const { blobs, blobId } = await blobFixture();
		await expectStatus(blobs.put(blobId, "blob before state"), 409);
	});

	it("round-trips a blob whose body matches its declared size", async () => {
		const { vaultId, blobs, blobId } = await blobFixture();
		await initializeCoordinatorState(vaultId);
		const payload = new TextEncoder().encode("blob bytes from bun");
		await expectStatus(blobs.put(blobId, payload), 201);
		const downloaded = await expectStatus(blobs.get(blobId), 200);
		expect(new Uint8Array(await downloaded.arrayBuffer())).toEqual(payload);
		await expectStatus(blobs.get(testId("missing-blob")), 404);
	});

	it("rejects uploads that would exceed the vault storage quota", async () => {
		const { vaultId, blobs, blobId } = await blobFixture();
		const storageLimitBytes = 1_000_000_000;
		await initializeCoordinatorState(vaultId, { storageLimitBytes });
		await expectStatus(blobs.put(testId("first-blob"), "1234"), 201);
		await runInDurableObject(env.SYNC_COORDINATOR.getByName(vaultId), async (_instance, state) => {
			state.storage.sql.exec("UPDATE coordinator_state SET storage_used_bytes = ? WHERE id = 1", storageLimitBytes - 1);
		});

		await expectStatus(blobs.put(blobId, "12"), 413);
		await expectStatus(blobs.get(blobId), 404);
	});

	it("accepts a file over 3 MB within the free plan storage quota", async () => {
		const { vaultId, blobs, blobId, key } = await blobFixture();
		await initializeCoordinatorState(vaultId, getSubscriptionPlanPolicy("free").limits);
		const payload = new Uint8Array(3_000_001);
		await expectStatus(blobs.put(blobId, payload), 201);
		expect((await env.SYNC_BLOBS.head(key))?.size).toBe(payload.byteLength);
	});

	it("rejects an oversized body without consuming the whole stream", async () => {
		const { vaultId, token, blobId, key } = await blobFixture();
		await initializeCoordinatorState(vaultId);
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

		const uploaded = await apiRequest(`/v1/vaults/${vaultId}/blobs/${blobId}`, {
			method: "PUT",
			headers: { authorization: `Bearer ${token}`, "x-blob-size": "1" },
			body: oversizedBody,
			// @ts-expect-error required by undici/workerd for streaming request bodies
			duplex: "half",
		});
		expect(uploaded.status).toBe(400);
		expect(await uploaded.json()).toMatchObject({ error: "size_mismatch" });
		await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));
		expect(bytesProduced).toBeLessThan(1024 * 1024);
		expect(await env.SYNC_BLOBS.head(key)).toBeNull();
	});

	it("rejects a short upload and lets the same ID retry with the complete body", async () => {
		const { vaultId, blobs, blobId, key } = await blobFixture();
		await initializeCoordinatorState(vaultId);
		const complete = new TextEncoder().encode("actual bytes!");
		const partial = complete.subarray(0, -1);
		const rejected = await readJson(blobs.put(blobId, partial, complete.byteLength), 400);
		expect(rejected).toMatchObject({ error: "size_mismatch" });
		expect(await env.SYNC_BLOBS.head(key)).toBeNull();
		await expectStatus(blobs.get(blobId), 404);

		await expectStatus(blobs.put(blobId, complete), 201);
		const stored = await env.SYNC_BLOBS.get(key);
		expect(new Uint8Array(await stored!.arrayBuffer())).toEqual(complete);
	});
});
