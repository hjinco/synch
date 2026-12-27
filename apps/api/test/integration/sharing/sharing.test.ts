import { runInDurableObject } from "@synch/cloudflare-test/worker";
import { describe, expect, it, onTestFinished, vi } from "bun:test";
import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { createDb } from "../../../src/deploy/runtimes/cloudflare/app-db";
import { invitation, sharingRefresh, vault, vaultKeyRequest, vaultMembership } from "../../../src/server/db/d1";
import {
	DEFAULT_VAULT_WRAPPER,
	asUser,
	blobApi,
	expectStatus,
	issueSyncToken,
	readJson,
	signUpAccount,
	signUpAndCreateVault,
} from "../../helpers/cloudflare/api";
import { deliverQueueMessage } from "../../helpers/cloudflare/bindings";
import {
	addOrganizationMember,
	createPlusOrganization,
	enroll,
	invite,
	joinOrganization,
	verifiedAccount,
} from "../../helpers/cloudflare/sharing";
import { openSyncSocket, socketRequest } from "../../helpers/cloudflare/socket";
import { testId } from "../../helpers/uuid";

describe("organization visibility on Cloudflare", () => {
	it("lists visible members and invitations without draining pending sharing refreshes", async () => {
		const owner = await signUpAndCreateVault();
		const account = await signUpAccount({ name: "Organization member" });
		const path = `/v1/organizations/${owner.organizationId}`;
		const api = asUser(account);
		const admin = asUser(owner);
		await expectStatus(api.get(`${path}/members`), 403);
		await expectStatus(api.get(`${path}/invitations`), 403);

		const db = createDb(env.DB);
		await addOrganizationMember(owner.organizationId, account.userId);
		const createdAt = new Date();
		const expired = {
			id: crypto.randomUUID(), organizationId: owner.organizationId, email: "expired@example.com",
			inviterId: owner.userId, role: "member", status: "pending", createdAt, expiresAt: new Date(0),
		};
		await db.insert(invitation).values(expired);
		const task = { vaultId: owner.vaultId, revision: crypto.randomUUID(), createdAt: Date.now() };
		await db.insert(sharingRefresh).values(task);

		expect(await readJson(api.get(`${path}/members`))).toEqual({
			members: [{ id: account.userId, name: "Organization member", email: account.email, role: "member" }],
		});
		expect(await readJson(api.get(`${path}/invitations`))).toEqual({ invitations: [] });
		expect(await readJson(admin.get(`${path}/members`))).toEqual({
			members: expect.arrayContaining([
				expect.objectContaining({ id: owner.userId, role: "owner" }),
				expect.objectContaining({ id: account.userId, role: "member" }),
			]),
		});
		expect(await readJson(admin.get(`${path}/invitations`))).toEqual({
			invitations: [{ ...expired, createdAt: createdAt.toISOString(), expiresAt: expired.expiresAt.toISOString() }],
		});
		expect(await db.select().from(sharingRefresh).where(eq(sharingRefresh.vaultId, owner.vaultId))).toEqual([task]);
	});

	it("reads role-specific details without running maintenance or adding queries per vault", async () => {
		const owner = await signUpAndCreateVault();
		const otherOwner = await signUpAndCreateVault();
		const account = await signUpAccount();
		const path = `/v1/organizations/${owner.organizationId}`;
		await expectStatus(asUser(account).get(path), 403);

		const db = createDb(env.DB);
		await addOrganizationMember(owner.organizationId, account.userId);
		async function addVault(name: string) {
			const id = crypto.randomUUID();
			await db.insert(vault).values({ id, organizationId: owner.organizationId, name, activeKeyVersion: 1 });
			await db.insert(vaultMembership).values({ vaultId: id, userId: owner.userId, isCreator: true, status: "active" });
			return id;
		}
		const extraVaultId = await addVault("Second vault");
		await db.insert(vaultMembership).values({
			vaultId: owner.vaultId, userId: account.userId, isCreator: false, status: "revoked", revokedAt: new Date(),
		});
		const tasks = [
			{ vaultId: owner.vaultId, revision: crypto.randomUUID(), createdAt: Date.now() },
			{ vaultId: otherOwner.vaultId, revision: crypto.randomUUID(), createdAt: Date.now() + 1 },
		];
		await db.insert(sharingRefresh).values(tasks);

		const expiredRequestId = crypto.randomUUID();
		await db.insert(vaultKeyRequest).values({
			id: expiredRequestId,
			vaultId: owner.vaultId,
			userId: account.userId,
			purpose: "enrollment",
			accessVersion: 1,
			publicKey: "test-public-key",
			status: "pending",
			expiresAt: 1,
			createdAt: 0,
		});

		const prepare = vi.spyOn(env.DB, "prepare");
		onTestFinished(() => prepare.mockRestore());
		async function details(actor: typeof account, count: number) {
			prepare.mockClear();
			const body = await readJson<{ vaults: unknown[] }>(asUser(actor).get(path));
			expect(body.vaults).toHaveLength(count);
			return { body, queries: prepare.mock.calls.length };
		}

		const ids = [owner.vaultId, extraVaultId];
		const ownerView = await details(owner, 2);
		expect(ownerView.body).toMatchObject({
			role: "owner",
			vaults: expect.arrayContaining(ids.map(id => expect.objectContaining({
				id, personal: true, status: "active",
				members: expect.arrayContaining([
					expect.objectContaining({ userId: owner.userId, status: "active" }),
					expect.objectContaining({ userId: account.userId, status: "pending_key" }),
				]),
			}))),
		});
		const memberView = await details(account, 2);
		expect(memberView.body).toMatchObject({
			role: "member",
			members: [{ id: account.userId }],
			invitations: [],
			vaults: expect.arrayContaining(ids.map(id => expect.objectContaining({
				id, personal: false, status: "pending_key", members: [],
			}))),
		});

		for (let i = 0; i < 4; i++) await addVault(`Extra vault ${i}`);
		expect((await details(owner, 6)).queries).toBe(ownerView.queries);
		expect((await details(account, 6)).queries).toBe(memberView.queries);
		for (const task of tasks) {
			expect(await db.select().from(sharingRefresh).where(eq(sharingRefresh.vaultId, task.vaultId))).toEqual([task]);
		}
		const [keyRequest] = await db.select().from(vaultKeyRequest).where(eq(vaultKeyRequest.id, expiredRequestId));
		expect(keyRequest?.status).toBe("pending");
	});

	it("keeps refreshes for other organizations queued during interactive updates", async () => {
		const owner = await createPlusOrganization();
		const other = await signUpAndCreateVault();
		const db = createDb(env.DB);
		const task = { vaultId: other.vaultId, revision: crypto.randomUUID(), createdAt: 1 };
		await db.insert(sharingRefresh).values(task);
		const refreshes = (id: string) => db.select().from(sharingRefresh).where(eq(sharingRefresh.vaultId, id));
		const api = asUser(owner);
		const organization = `/v1/organizations/${owner.organizationId}`;
		await expectStatus(api.get(organization), 200);
		expect(await refreshes(other.vaultId)).toEqual([task]);

		const admin = await joinOrganization(owner, "admin");
		expect(await refreshes(other.vaultId)).toEqual([task]);
		await enroll(owner, admin);
		expect(await refreshes(other.vaultId)).toEqual([task]);

		const memberPath = `${organization}/members/${admin.userId}`;
		await expectStatus(api.patch(memberPath, { role: "member" }), 200);
		expect(await refreshes(other.vaultId)).toEqual([task]);
		expect(await readJson(api.delete(memberPath))).toEqual({ pending: false });
		expect(await refreshes(owner.vaultId)).toEqual([]);
		expect(await refreshes(other.vaultId)).toEqual([task]);
	});
});

describe("shared vault access", () => {
	it("uses organization roles for vault management and preserves content access on demotion", async () => {
		const owner = await createPlusOrganization();
		const admin = await joinOrganization(owner, "admin");
		const api = asUser(admin);
		const { organizationId, vaultId } = owner;
		const organization = `/v1/organizations/${organizationId}`;
		expect(await readJson(api.get(organization))).toMatchObject({
			vaults: [{ id: vaultId, canManage: true, status: "pending_key" }],
		});
		const created = await readJson<{ vault: { id: string } }>(api.post("/v1/vaults", {
			name: "Created by admin", organizationId, initialWrapper: DEFAULT_VAULT_WRAPPER,
		}), 201);
		// The owner can manage the new vault even before receiving its key.
		await expectStatus(asUser(owner).delete(`/v1/vaults/${created.vault.id}`), 200);

		await enroll(owner, admin);
		const { token } = await issueSyncToken(admin.sessionCookie, vaultId, testId("admin-device"));
		await expectStatus(asUser(owner).patch(`${organization}/members/${admin.userId}`, { role: "member" }), 200);
		await expectStatus(api.get(`/v1/vaults/${vaultId}/bootstrap`), 200);
		await expectStatus(blobApi(vaultId, token).get(testId("missing")), 404);
		await expectStatus(api.delete(`/v1/vaults/${vaultId}`), 403);
	});

	it("lets members edit content but blocks vault management and retired grant routes", async () => {
		const owner = await createPlusOrganization();
		const member = await joinOrganization(owner, "member");
		await enroll(owner, member);
		const { organizationId, vaultId } = owner;
		const api = asUser(member);
		const path = `/v1/vaults/${vaultId}`;
		const { token } = await issueSyncToken(member.sessionCookie, vaultId, testId("member-device"));
		await openSyncSocket(vaultId, token);
		await expectStatus(blobApi(vaultId, token).put(testId("member-edit"), "member ciphertext"), 201);
		await expectStatus(api.delete(path), 403);
		await expectStatus(api.post("/v1/vaults", {
			name: "Member cannot create", organizationId, initialWrapper: DEFAULT_VAULT_WRAPPER,
		}), 403);
		for (const endpoint of ["grants", "members"]) {
			await expectStatus(asUser(owner).post(`${path}/${endpoint}`, { userId: member.userId }), 410);
		}
		await expectStatus(asUser(owner).delete(`${path}/members/${member.userId}`), 410);
		await expectStatus(api.get(`${path}/bootstrap`), 200);
	});

	it("revokes only the departing member's sockets and requires fresh credentials after rejoining", async () => {
		const owner = await createPlusOrganization();
		const member = await verifiedAccount();
		const invitation = await invite(owner, member);
		await expectStatus(invitation.respond("accept"), 200);
		await enroll(owner, member);
		const { organizationId, vaultId } = owner;
		const localVaultId = testId("member-device");
		const { token } = await issueSyncToken(member.sessionCookie, vaultId, localVaultId);
		const { closed } = await openSyncSocket(vaultId, token);
		const ownerToken = await issueSyncToken(owner.sessionCookie, vaultId, testId("owner-device"));
		const ownerSocket = await openSyncSocket(vaultId, ownerToken.token);

		await expectStatus(asUser(owner).delete(`/v1/organizations/${organizationId}/members/${member.userId}`), 200);
		expect((await closed).code).toBe(1012);
		const reply = await ownerSocket.request({ type: "heartbeat", requestId: "owner-still-connected" });
		expect(reply).toMatchObject({ type: "heartbeat_ack", requestId: "owner-still-connected" });
		const revocations = await runInDurableObject(env.SYNC_COORDINATOR.getByName(vaultId), async (_, state) =>
			state.storage.sql.exec("SELECT key, minimum_version FROM sync_access_revocations").toArray(),
		);
		expect(revocations).toContainEqual({ key: `user:${member.userId}`, minimum_version: 2 });
		await expectStatus(blobApi(vaultId, token).get(testId("old-blob")), 403);
		await expectStatus(asUser(member).post("/v1/sync/token", { vaultId, localVaultId }), 403);

		// Replaying the old invitation is idempotent and cannot restore access.
		await expectStatus(invitation.respond("accept"), 200);
		await expectStatus(asUser(member).get(`/v1/vaults/${vaultId}/bootstrap`), 403);
		const renewedInvitation = await invite(owner, member);
		await expectStatus(renewedInvitation.respond("accept"), 200);
		await enroll(owner, member);
		const membership = await env.DB.prepare("SELECT access_version FROM vault_membership WHERE vault_id=? AND user_id=?")
			.bind(vaultId, member.userId).first();
		expect(membership).toEqual({ access_version: 3 });
		await expectStatus(socketRequest(vaultId, token), 403);
		const renewed = await issueSyncToken(member.sessionCookie, vaultId, localVaultId);
		const reconnected = await openSyncSocket(vaultId, renewed.token);
		expect(await reconnected.request({
			type: "hello", requestId: "renewed-hello", lastKnownCursor: 0, clientType: "cli", clientVersion: "0.1.0",
		})).toMatchObject({ type: "hello_ack", requestId: "renewed-hello" });
	});

	it("suspends shared sync on subscription notifications and preserves retention and membership", async () => {
		const owner = await createPlusOrganization();
		const { organizationId, vaultId } = owner;
		const localVaultId = testId("owner-device");
		const blobId = testId("paused-history");
		const setExpiry = (time: number) => env.DB.prepare("UPDATE polar_subscription SET period_end=? WHERE organization_id=?")
			.bind(time, organizationId).run();
		await env.DB.prepare("UPDATE vault SET shared_at=? WHERE id=?").bind(Date.now(), vaultId).run();
		const { token } = await issueSyncToken(owner.sessionCookie, vaultId, localVaultId);
		const { request, closed } = await openSyncSocket(vaultId, token);
		const blobs = blobApi(vaultId, token);
		await expectStatus(blobs.put(blobId, "retained ciphertext"), 201);

		// The queued policy refresh closes idle sockets. The Durable Object does not poll D1.
		await setExpiry(Date.now() - 1);
		const heartbeat = await request({ type: "heartbeat", requestId: "before-webhook" });
		expect(heartbeat).toMatchObject({ type: "heartbeat_ack", requestId: "before-webhook" });
		await deliverQueueMessage({ type: "subscription_policy_refresh", organizationId });
		expect((await closed).code).toBe(1012);
		await expectStatus(blobs.get(blobId), 403);
		await expectStatus(socketRequest(vaultId, token), 403);
		const denied = await readJson(asUser(owner).post("/v1/sync/token", { vaultId, localVaultId }), 403);
		expect(denied).toMatchObject({ error: "sharing_suspended" });

		const stub = env.SYNC_COORDINATOR.getByName(vaultId);
		await runInDurableObject(stub, async (instance, state) => {
			const sql = state.storage.sql;
			const expiredAt = Date.now() - 1;
			const versionId = testId("retained-version");
			sql.exec("UPDATE blobs SET delete_after=? WHERE blob_id=unhex(?, '-')", expiredAt, blobId);
			sql.exec(
				`INSERT INTO entry_versions (
					version_id, entry_id, source_revision, op_type, blob_id, encrypted_metadata,
					reason, bucket_start_ms, captured_at, expires_at, created_by_user_id, created_by_local_vault_id
				) VALUES (unhex(?, '-'), unhex(?, '-'), 1, 'upsert', unhex(?, '-'), 'ciphertext', 'auto', NULL, 1, ?, 'owner', unhex(?, '-'))`,
				versionId, testId("old-entry"), blobId, expiredAt, testId("device"),
			);
			await instance.runGc();
			expect(sql.exec("SELECT 1 FROM entry_versions WHERE version_id=unhex(?, '-')", versionId).toArray()).toHaveLength(1);
			expect(sql.exec("SELECT 1 FROM blobs WHERE blob_id=unhex(?, '-')", blobId).toArray()).toHaveLength(1);
			expect(sql.exec("SELECT version_history_retention_days AS days, storage_limit_bytes AS quota FROM coordinator_state").one())
				.toEqual({ days: 365, quota: 30_000_000 });
		});
		const membership = await env.DB.prepare("SELECT status FROM vault_membership WHERE vault_id=?").bind(vaultId).first();
		expect(membership).toEqual({ status: "active" });

		await setExpiry(Date.now() + 86_400_000);
		await deliverQueueMessage({ type: "subscription_policy_refresh", organizationId });
		expect(await runInDurableObject(stub, async (_, state) =>
			state.storage.sql.exec("SELECT storage_limit_bytes FROM coordinator_state").one().storage_limit_bytes,
		)).toBe(5_000_000_000);
		const renewed = await issueSyncToken(owner.sessionCookie, vaultId, localVaultId);
		await openSyncSocket(vaultId, renewed.token);
	});
});
