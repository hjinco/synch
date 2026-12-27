import { runInDurableObject } from "@synch/cloudflare-test/worker";
import { describe, expect, it } from "bun:test";
import { env } from "cloudflare:workers";
import {
	apiRequest,
	apiRequestFor,
	asUser,
	blobApi,
	expectStatus,
	issueSyncToken,
	postJson,
	readJson,
	signUpAccount,
} from "../../helpers/cloudflare/api";
import { openSyncSocket, socketRequest } from "../../helpers/cloudflare/socket";
import { testId } from "../../helpers/uuid";
import { blockMutation, expectCiphertext, json, plan, transferClient } from "../../helpers/v3/client";
import { createAuthorizedSyncSession, createStagedSyncSession } from "./helpers";

function adminApi(vaultId: string) {
	const ADMIN_TOKEN = "integration-admin-token";
	const request = apiRequestFor({ ...env, ADMIN_TOKEN });
	const headers = { authorization: `Bearer ${ADMIN_TOKEN}` };
	const base = `/admin/v1/vaults/${vaultId}`;
	return {
		state: () => request(`${base}/sync-state`, { headers }),
		pause: (reason: string) => request(`${base}/sync-pause`, postJson({ reason }, headers)),
		resume: () => request(`${base}/sync-resume`, postJson(undefined, headers)),
		repair: () => request(`${base}/sync-repair`, postJson(undefined, headers)),
	};
}

async function expectPaused(response: Promise<Response>) {
	expect(await readJson(response, 503)).toMatchObject({ error: "sync_paused" });
}

describe("admin sync repair", () => {
	it("repairs an unreferenced stale staged blob through the admin API", async () => {
		const localVaultId = testId("repair-device");
		const { primary, stub, blobs, blobId } = await createStagedSyncSession(localVaultId, "stale blob");
		const { vaultId, sessionCookie } = primary;
		const now = Date.now();
		await runInDurableObject(stub, async (_instance, state) => {
			state.storage.sql.exec(
				"UPDATE blobs SET created_at = ?, last_uploaded_at = ?, delete_after = ? WHERE blob_id = unhex(?, '-')",
				now - 2 * 60 * 60 * 1000,
				now - 2 * 60 * 60 * 1000,
				now - 60 * 60 * 1000,
				blobId,
			);
			state.storage.sql.exec(
				"UPDATE coordinator_state SET sync_paused_at = ?, sync_pause_reason = ? WHERE id = 1",
				now - 60 * 60 * 1000,
				`staged blob ${blobId} remained staged for at least one hour`,
			);
		});

		await expectPaused(asUser(primary).post("/v1/sync/token", { vaultId, localVaultId }));
		expect(await readJson(adminApi(vaultId).repair())).toMatchObject({
			status: "repaired",
			deletedStagedBlobCount: 1,
			remainingStaleStagedBlobCount: 0,
		});
		await expectStatus(blobs.get(blobId), 404);
		await runInDurableObject(stub, async (_instance, state) => {
			const { sql } = state.storage;
			expect(sql.exec("SELECT sync_paused_at FROM coordinator_state WHERE id = 1").one().sync_paused_at).toBeNull();
			expect(sql.exec("SELECT blob_id FROM blobs WHERE blob_id = unhex(?, '-')", blobId).toArray()).toEqual([]);
		});

		const renewed = await issueSyncToken(sessionCookie, vaultId, localVaultId);
		const active = blobApi(vaultId, renewed.token);
		await expectStatus(active.put(blobId, "retry after repair"), 201);
		const downloaded = await expectStatus(active.get(blobId), 200);
		expect(await downloaded.text()).toBe("retry after repair");
	});

	it("blocks socket reconnects and blob transfers until resume, preserving stored ciphertext", async () => {
		const localVaultId = testId("pause-device");
		const { primary, token, blobs, blobId } = await createStagedSyncSession(localVaultId, "keep this ciphertext");
		const { vaultId, sessionCookie } = primary;
		const { closed } = await openSyncSocket(vaultId, token, "bearer");
		const admin = adminApi(vaultId);
		const pauseState = await readJson(admin.pause("excessive requests"));
		expect(pauseState).toMatchObject({ syncPause: { reason: "manual: excessive requests" } });
		expect(await closed).toMatchObject({ code: 1013, reason: "sync paused for vault repair" });
		expect(await readJson(admin.state())).toEqual(pauseState);
		expect(await readJson(admin.pause("retry"))).toEqual(pauseState);
		await expectStatus(admin.repair(), 409);

		const blockedId = crypto.randomUUID();
		await expectPaused(socketRequest(vaultId, token, "bearer"));
		await expectPaused(blobs.get(blobId));
		await expectPaused(blobs.put(blockedId, "x"));

		expect(await readJson(admin.resume())).toEqual({ syncPause: null });
		await expectStatus(blobs.get(blockedId), 404);
		const downloaded = await expectStatus(blobs.get(blobId), 200);
		expect(await downloaded.text()).toBe("keep this ciphertext");
		await issueSyncToken(sessionCookie, vaultId, localVaultId);
	});

	it("allows an authorized explicit restart but never resumes through automatic token refresh", async () => {
		const localVaultId = testId("restart-device");
		const { primary: owner, stub } = await createStagedSyncSession(localVaultId, "preserve");
		const other = await signUpAccount();
		const { vaultId } = owner;
		const admin = adminApi(vaultId);
		const refresh = { vaultId, localVaultId };
		const restart = { ...refresh, resumeSync: true };
		const paused = await readJson(admin.pause("manual restart test"));
		expect(paused).toMatchObject({ syncPause: { reason: "manual: manual restart test" } });
		await expectPaused(asUser(owner).post("/v1/sync/token", refresh));
		expect(await readJson(admin.state())).toEqual(paused);
		await expectStatus(asUser(other).post("/v1/sync/token", restart), 403);
		expect(await readJson(admin.state())).toEqual(paused);
		await expectStatus(asUser(owner).post("/v1/sync/token", restart), 200);
		expect(await readJson(admin.state())).toEqual({ syncPause: null });

		await runInDurableObject(stub, async (_instance, state) => {
			state.storage.sql.exec("UPDATE coordinator_state SET sync_paused_at = 1, sync_pause_reason = 'repair required' WHERE id = 1");
		});
		await expectPaused(asUser(owner).post("/v1/sync/token", restart));
		expect(await readJson(admin.state())).toMatchObject({ syncPause: { reason: "repair required" } });
	});

	it("holds v3 sync during an incident until operator resume, without disturbing other vaults", async () => {
		const { primary, stub, session, token } = await createAuthorizedSyncSession(testId("incident-device"));
		const { vaultId } = primary;
		const admin = adminApi(vaultId);
		const client = transferClient(apiRequest, token);
		const file = plan();
		const pending = plan();
		const commit = (input: typeof file) => runInDurableObject(stub, instance =>
			instance.commitMutations(session, {
				type: "commit_mutations", requestId: input.mutationId, mutations: [blockMutation(input)],
			}));
		await json(client.begin(file));
		expect((await commit(file)).message).toMatchObject({ cursor: 1, results: [{ revision: 1 }] });
		await json(client.begin(pending));
		const { closed } = await openSyncSocket(vaultId, token, "bearer");
		const original = await readJson(admin.pause("incident: sync rollout"));
		expect((await closed).code).toBe(1013);
		await expectPaused(asUser(primary).post("/v1/sync/token", {
			vaultId, localVaultId: session.localVaultId, resumeSync: true,
		}));
		expect(await readJson(admin.state())).toEqual(original);
		await expectPaused(client.begin(plan()));
		await expectPaused(client.status(pending));
		await expectPaused(client.direct(file.root.blobId, file.entryId, 1));
		await expect(commit(pending)).rejects.toMatchObject({ status: 503 });
		await runInDurableObject(stub, async (instance, state) => {
			await expect(instance.listEntryVersions(session, {
				type: "list_entry_versions", requestId: "versions", entryId: file.entryId, before: null, limit: 5,
			})).rejects.toMatchObject({ status: 503 });
			expect(state.storage.sql.exec("SELECT current_cursor FROM coordinator_state").one().current_cursor).toBe(1);
		});
		const other = await createAuthorizedSyncSession(testId("unaffected-device"));
		const active = transferClient(apiRequest, other.token);
		expect(await json(active.begin(plan()))).toMatchObject({ phase: "sealed" });

		await expectStatus(admin.resume(), 200);
		expect((await commit(pending)).message).toMatchObject({ cursor: 2, results: [{ revision: 1 }] });
		await expectCiphertext(client.direct(file.root.blobId, file.entryId, 1), file.root);
	});
});
