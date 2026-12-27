import { encodeBase64 } from "../../web/vendor/vault-crypto.js";
import { DEFAULT_VAULT_WRAPPER, expectStatus, readJson, type AccountFixture, type TestApi } from "./api-client";
import type { runVaultClient } from "./vault-client.mjs";

type Owner = Awaited<ReturnType<TestApi["createVault"]>>;
type Role = "member" | "admin";

// The same invitation and key exchange run against the Worker and self-hosted API.
export function createSharingClient(asUser: TestApi["asUser"], client: typeof runVaultClient) {
	async function invite(owner: Owner, recipient: AccountFixture, role: Role = "member") {
		const path = `/v1/organizations/${owner.organizationId}/invitations`;
		const { id } = await readJson<{ id: string }>(asUser(owner).post(path, { email: recipient.email, role }), 201);
		const invitation = `/v1/invitations/${id}`;
		return {
			id,
			invitation,
			respond: (action: "accept" | "reject") => asUser(recipient).post(`${invitation}/${action}`),
			manage: (action: "cancel" | "resend") => asUser(owner).post(`${path}/${id}/${action}`),
		};
	}

	async function requestKey(owner: Owner, recipient: AccountFixture, id = crypto.randomUUID()) {
		const { vaultId } = owner;
		const { userId } = recipient;
		const path = `/v1/vaults/${vaultId}/key-requests`;
		const detail = `${path}/${id}`;
		const receiver = await client({ op: "receiver" });
		if (typeof receiver === "string" || !("publicKey" in receiver)) throw new Error("Missing receiver");
		const { publicKey } = receiver;
		const { accessVersion } = await readJson<{ accessVersion: number }>(
			asUser(recipient).post(path, { id, publicKey }), 201,
		);
		const context = { requestId: id, vaultId, userId, accessVersion };
		const key = encodeBase64(crypto.getRandomValues(new Uint8Array(32)));
		const envelope = await client({ op: "seal", key, publicKey, context });
		return {
			id, path, detail, receiver, context, key,
			state: () => asUser(recipient).get(detail),
			approve: (actor: AccountFixture) => asUser(actor).post(`${detail}/approve`, { envelope }),
			complete: (actor: AccountFixture, binding = { vaultId, userId }) =>
				asUser(actor).post(`${detail}/complete`, {
					envelope: { ...DEFAULT_VAULT_WRAPPER.envelope, version: 2, binding },
				}),
		};
	}

	async function enroll(owner: Owner, recipient: AccountFixture) {
		const transfer = await requestKey(owner, recipient);
		await expectStatus(transfer.approve(owner), 200);
		await expectStatus(transfer.complete(recipient), 200);
	}

	async function shareVault(owner: Owner, recipient: AccountFixture) {
		const { respond } = await invite(owner, recipient);
		await expectStatus(respond("accept"), 200);
		await enroll(owner, recipient);
		return () => readJson(asUser(owner).delete(`/v1/organizations/${owner.organizationId}/members/${recipient.userId}`));
	}

	return { invite, requestKey, enroll, shareVault };
}
