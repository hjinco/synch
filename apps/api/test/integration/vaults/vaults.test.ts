import { createScheduledController } from "@synch/cloudflare-test/worker";
import { describe, expect, it } from "bun:test";
import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { createDb } from "../../../src/deploy/runtimes/cloudflare/app-db";
import { SHARING_REFRESH_CRON } from "../../../src/deploy/runtimes/cloudflare/sharing-refresh";
import community from "../../../src/deploy/targets/cloudflare-community/worker";
import * as schema from "../../../src/server/db/d1";
import { createVaultStore } from "../../../src/server/modules/vault/storage";
import { blobObjectKey } from "../../../src/server/platform/blob/object-key";
import {
	DEFAULT_VAULT_WRAPPER,
	blobApi,
	apiRequestFor,
	asUser,
	createTestApiClient,
	expectStatus,
	issueSyncToken,
	readJson,
	signUpAccount,
	signUpAndCreateVault,
} from "../../helpers/cloudflare/api";
import { unavailableCoordinator } from "../../helpers/cloudflare/bindings";
import { addOrganizationMember } from "../../helpers/cloudflare/sharing";
import { testId } from "../../helpers/uuid";

function vaultInput(name: string, initialWrapper = DEFAULT_VAULT_WRAPPER) {
	return { name, initialWrapper };
}

function communityApi(owner: Awaited<ReturnType<typeof signUpAccount>>) {
	const request = apiRequestFor({
		...env,
		target: "community",
		AUTH_ALLOWED_EMAILS: owner.email,
		POLICY_REFRESH_QUEUE: undefined,
	});
	return createTestApiClient(request).asUser(owner);
}

describe("vault creation and discovery", () => {
	it("returns the same vault in the listing and bootstrap, with the initial password wrapper", async () => {
		const owner = await signUpAndCreateVault();
		const api = asUser(owner);
		const vault = {
			id: owner.vaultId,
			organizationId: owner.organizationId,
			name: owner.vaultName,
			activeKeyVersion: 1,
		};

		expect(await readJson(api.get("/v1/vaults"))).toMatchObject({ vaults: [{ ...vault, canChangePassword: true }] });
		expect(await readJson(api.get(`/v1/vaults/${owner.vaultId}/bootstrap`))).toMatchObject({
			vault,
			wrappers: [{ kind: "password", keyVersion: 1, envelope: { kdf: { name: "argon2id" } } }],
		});
	});

	it("scopes same-named vaults to their organizations and accounts", async () => {
		const first = await signUpAndCreateVault("Reusable Name");
		const other = await signUpAndCreateVault("Reusable Name");
		expect(first.organizationId).not.toBe(other.organizationId);
		expect(first.vaultName).toBe(other.vaultName);

		const list = (organizationId: string) => {
			const query = new URLSearchParams({ organizationId, includeDeleting: "true" });
			return readJson(asUser(first).get(`/v1/vaults?${query.toString()}`));
		};
		expect(await list(first.organizationId)).toMatchObject({ vaults: [{ id: first.vaultId }] });
		expect(await list(other.organizationId)).toMatchObject({ vaults: [] });
	});

	it("enforces the free plan vault limit until the first vault is deleted", async () => {
		const owner = await signUpAndCreateVault("Personal");
		const api = asUser(owner);
		const denied = await readJson(api.post("/v1/vaults", vaultInput("Personal")), 403);
		expect(denied).toMatchObject({ error: "vault_limit_exceeded" });

		await expectStatus(api.delete(`/v1/vaults/${owner.vaultId}`), 200);
		const created = await readJson(api.post("/v1/vaults", vaultInput("Replacement")), 201);
		expect(created).toMatchObject({ vault: { name: "Replacement" } });
	});

	it("allows multiple self-hosted vaults but requires unique active names", async () => {
		const owner = await signUpAndCreateVault("Personal");
		const api = communityApi(owner);
		const duplicate = await readJson(api.post("/v1/vaults", vaultInput("Personal")), 409);
		expect(duplicate).toMatchObject({ error: "vault_name_exists" });
		const created = await readJson(api.post("/v1/vaults", vaultInput("Work")), 201);
		expect(created).toMatchObject({ vault: { name: "Work" } });
	});

	it("omits billing URLs for self-hosted organization lists and details", async () => {
		const owner = await signUpAndCreateVault();
		const api = communityApi(owner);
		const expected = { id: owner.organizationId, plan: { id: "self_hosted" }, billingUrl: null };
		expect(await readJson(api.get("/v1/organizations"))).toMatchObject({ organizations: [expected] });
		expect(await readJson(api.get(`/v1/organizations/${owner.organizationId}`))).toMatchObject(expected);
	});

	it.each([
		{
			name: "excessive Argon2 memory",
			mutate: (wrapper: typeof DEFAULT_VAULT_WRAPPER) => {
				wrapper.envelope.kdf.memoryKiB = 1_048_576;
			},
		},
		{
			name: "invalid salt base64",
			mutate: (wrapper: typeof DEFAULT_VAULT_WRAPPER) => {
				wrapper.envelope.kdf.salt = "not-base64";
			},
		},
		{
			name: "incorrect nonce length",
			mutate: (wrapper: typeof DEFAULT_VAULT_WRAPPER) => {
				wrapper.envelope.wrap.nonce = "AAECAwQFBgc=";
			},
		},
		{
			name: "incorrect ciphertext length",
			mutate: (wrapper: typeof DEFAULT_VAULT_WRAPPER) => {
				wrapper.envelope.wrap.ciphertext =
					"c3luY3ZhdWx0LXdyYXBwZWQtdmF1bHQta2V5LXYxLXRlc3QtY2lwaGVydGV4dA==";
			},
		},
	])("rejects an unsafe vault key envelope: $name", async ({ mutate }) => {
		const account = await signUpAccount();
		const wrapper = structuredClone(DEFAULT_VAULT_WRAPPER);
		mutate(wrapper);

		await expectStatus(asUser(account).post("/v1/vaults", vaultInput("Unsafe envelope", wrapper)), 400);
	});

	it("rolls back vault creation when the initial wrapper cannot be stored", async () => {
		const account = await signUpAccount();
		const db = createDb(env.DB);
		const repository = createVaultStore(db);
		const organizationId = await repository.readDefaultOrganizationIdForUser(account.userId);
		if (!organizationId) {
			throw new Error("test account is missing an organization");
		}
		const vaultName = `Atomic Vault ${crypto.randomUUID()}`;

		await env.DB.prepare(`CREATE TRIGGER fail_initial_wrapper BEFORE INSERT ON vault_key_wrapper
			BEGIN SELECT RAISE(ABORT, 'initial wrapper write failed'); END`).run();
		try {
			await expect(
				repository.createVaultForUser(account.userId, organizationId, vaultName, DEFAULT_VAULT_WRAPPER),
			).rejects.toThrow("initial wrapper write failed");
		} finally {
			await env.DB.prepare("DROP TRIGGER fail_initial_wrapper").run();
		}

		const rows = await db
			.select({ id: schema.vault.id })
			.from(schema.vault)
			.where(eq(schema.vault.name, vaultName));

		expect(rows).toEqual([]);
	});
});

describe("vault access", () => {
	it("denies token issuance and deletion for another user's vault", async () => {
		const owner = await signUpAndCreateVault();
		const other = asUser(await signUpAccount());
		const { vaultId } = owner;
		await expectStatus(other.post("/v1/sync/token", { vaultId, localVaultId: testId("foreign") }), 403);
		await expectStatus(other.delete(`/v1/vaults/${vaultId}`), 403);
		expect(await readJson(asUser(owner).get("/v1/vaults"))).toMatchObject({ vaults: [{ id: vaultId }] });
	});

	it("lists a vault for pending members but prevents bypassing key approval", async () => {
		const owner = await signUpAndCreateVault();
		const member = await signUpAndCreateVault();
		const { vaultId, organizationId } = owner;
		await addOrganizationMember(organizationId, member.userId);

		const api = asUser(member);
		expect(await readJson(api.get("/v1/vaults"))).toMatchObject({
			vaults: expect.arrayContaining([expect.objectContaining({ id: vaultId, canChangePassword: false })]),
		});
		await expectStatus(api.post("/v1/sync/token", { vaultId, localVaultId: testId("pending") }), 403);
		await expectStatus(asUser(owner).post(`/v1/vaults/${vaultId}/members`, {
			userId: member.userId,
			role: "member",
			memberWrapper: { kind: "member", envelope: DEFAULT_VAULT_WRAPPER.envelope },
		}), 410);
		await expectStatus(api.get(`/v1/vaults/${vaultId}/bootstrap`), 403);
	});
});

describe("vault deletion", () => {
	it("purges vault data and immediately denies access, including existing tokens", async () => {
		const owner = await signUpAndCreateVault();
		const api = asUser(owner);
		const { vaultId } = owner;
		const blobId = testId("old-blob");
		const key = blobObjectKey(vaultId, blobId);
		await env.SYNC_BLOBS.put(key, "encrypted payload");
		const { token } = await issueSyncToken(owner.sessionCookie, vaultId, testId("existing-device"));

		const deleted = await readJson(api.delete(`/v1/vaults/${vaultId}`));
		expect(deleted).toEqual({ vault: { id: vaultId, deletionStatus: "deleted" } });
		expect(await env.SYNC_BLOBS.head(key)).toBeNull();
		expect(await env.DB.prepare("SELECT id FROM vault WHERE id = ?").bind(vaultId).first()).toBeNull();
		expect(await env.DB.prepare("SELECT vault_id FROM vault_purge_job WHERE vault_id = ?").bind(vaultId).first()).toBeNull();
		expect(await readJson(api.get("/v1/vaults"))).toMatchObject({ vaults: [] });
		await expectStatus(blobApi(vaultId, token).get(blobId), 403);
		await expectStatus(api.get(`/v1/vaults/${vaultId}/bootstrap`), 403);
		await expectStatus(api.post("/v1/sync/token", { vaultId, localVaultId: testId("deleted") }), 403);
	});

	it("recovers a failed delete request on a later maintenance run", async () => {
		const owner = await signUpAndCreateVault();
		const { vaultId } = owner;
		const testEnv = { ...env, AUTH_ALLOWED_EMAILS: owner.email };
		const unavailable = apiRequestFor({
			...testEnv,
			target: "community",
			SYNC_COORDINATOR: unavailableCoordinator,
		});
		const deleted = await readJson(createTestApiClient(unavailable).asUser(owner).delete(`/v1/vaults/${vaultId}`), 202);
		expect(deleted).toEqual({ vault: { id: vaultId, deletionStatus: "failed" } });
		const job = env.DB.prepare("SELECT attempt, status FROM vault_purge_job WHERE vault_id = ?").bind(vaultId);
		expect(await job.first()).toEqual({ attempt: 1, status: "failed" });

		await env.DB.prepare("UPDATE vault_purge_job SET available_at = 0 WHERE vault_id = ?").bind(vaultId).run();
		await community.scheduled(createScheduledController({ cron: SHARING_REFRESH_CRON }), testEnv);
		expect(await job.first()).toBeNull();
		expect(await env.DB.prepare("SELECT id FROM vault WHERE id = ?").bind(vaultId).first()).toBeNull();
	});

	it("deletes a self-hosted vault without queue bindings", async () => {
		const owner = await signUpAndCreateVault();
		const api = communityApi(owner);
		const deleted = await readJson(api.delete(`/v1/vaults/${owner.vaultId}`));
		expect(deleted).toEqual({ vault: { id: owner.vaultId, deletionStatus: "deleted" } });
		expect(await readJson(api.get("/v1/vaults"))).toMatchObject({ vaults: [] });
	});
});
