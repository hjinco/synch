import { describe, expect, it } from "bun:test";
import { env } from "cloudflare:workers";
import { apiRequest, asUser, expectStatus, postJson, readJson, signUpAndCreateVault } from "../../helpers/cloudflare/api";
import {
	addSubscription,
	clientOperation,
	createPlusOrganization,
	invite,
	joinOrganization,
	requestKey,
	verifiedAccount,
} from "../../helpers/cloudflare/sharing";

describe("organization invitations", () => {
	it("requires Plus, a trusted origin, an organization-wide invite and the intended recipient", async () => {
		const owner = await signUpAndCreateVault();
		const recipient = await verifiedAccount();
		const api = asUser(owner);
		const { organizationId, vaultId } = owner;
		const path = `/v1/organizations/${organizationId}/invitations`;
		const input = { email: recipient.email, role: "member" };
		await expectStatus(api.post(path, input), 403);
		await expectStatus(api.post("/v1/auth/organization/invite-member", { ...input, organizationId }), 403);

		await addSubscription({ organizationId });
		// A stale form must not silently turn a selected-vault invite into a broader grant.
		for (const vault of [{ vaultId }, { vaultId, role: "admin" }]) {
			await expectStatus(api.post(path, { ...input, vaults: [vault] }), 400);
		}
		await expectStatus(apiRequest(path, postJson(input, {
			cookie: owner.sessionCookie, origin: "https://untrusted.example",
		})), 403);

		const { invitation, respond } = await invite(owner, recipient);
		await expectStatus(api.post(`${invitation}/accept`), 403);
		await expectStatus(respond("accept"), 200);
	});

	it.each(["canceled", "rejected", "expired"])("keeps a %s invitation closed without granting membership", async status => {
		const owner = await createPlusOrganization();
		const recipient = await verifiedAccount();
		const { id, invitation, respond, manage } = await invite(owner, recipient);
		if (status === "expired") {
			await env.DB.prepare("UPDATE invitation SET expires_at=0 WHERE id=?").bind(id).run();
		} else {
			await expectStatus(status === "canceled" ? manage("cancel") : respond("reject"), 200);
		}

		const unavailable = { error: "invitation_unavailable" };
		expect(await readJson(respond("accept"), 409)).toMatchObject(unavailable);
		expect(await readJson(manage("resend"), 409)).toMatchObject(unavailable);
		expect(await readJson(asUser(recipient).get(invitation))).toMatchObject({ id, status });
		const membership = await env.DB.prepare("SELECT id FROM member WHERE organization_id=? AND user_id=?")
			.bind(owner.organizationId, recipient.userId).first();
		expect(membership).toBeNull();
	});

	it("resends the same pending invitation after the delivery cooldown", async () => {
		const owner = await createPlusOrganization();
		const recipient = await verifiedAccount();
		const { id, invitation, respond, manage } = await invite(owner, recipient);
		const state = () => readJson(asUser(recipient).get(invitation));
		expect(await readJson(manage("resend"), 429)).toMatchObject({ error: "delivery_rate_limited" });
		await env.DB.prepare("UPDATE sharing_audit SET created_at=? WHERE target_id=? AND action='invitation_delivery'")
			.bind(Date.now() - 60_000, id).run();
		expect(await readJson(manage("resend"))).toMatchObject({ id });
		expect(await state()).toMatchObject({ status: "pending" });
		await expectStatus(respond("accept"), 200);
		expect(await state()).toMatchObject({ status: "accepted" });
	});
});

describe("organization billing", () => {
	it("checks the selected organization for status and each billing operation", async () => {
		const owner = await createPlusOrganization();
		const recipient = await verifiedAccount();
		const { respond } = await invite(owner, recipient);
		const { organizationId } = owner;
		const path = `/v1/billing/status?organizationId=${organizationId}`;
		const api = asUser(recipient);
		const denied = { error: "billing_permission_required" };
		const expectWriteDenied = async () => {
			for (const action of ["checkout", "change", "portal"]) {
				const body = action === "portal" ? { organizationId } :
					{ organizationId, planId: "plus", billingInterval: "monthly" };
				expect(await readJson(api.post(`/v1/billing/${action}`, body), 403), action).toMatchObject(denied);
			}
		};

		expect(await readJson(api.get(path), 403)).toMatchObject(denied);
		await expectWriteDenied();
		await expectStatus(respond("accept"), 200);
		expect(await readJson(api.get(path))).toMatchObject({ canManageBilling: false, planId: "plus" });
		await expectWriteDenied();

		const memberPath = `/v1/organizations/${organizationId}/members/${recipient.userId}`;
		await expectStatus(asUser(owner).patch(memberPath, { role: "admin" }), 200);
		for (const actor of [owner, recipient]) {
			expect(await readJson(asUser(actor).get(path))).toMatchObject({ canManageBilling: true, planId: "plus" });
		}
	});
});

describe("vault key enrollment", () => {
	it("rejects malformed key material and exposes only the member's approved wrapper", async () => {
		const owner = await createPlusOrganization();
		const member = await joinOrganization(owner, "member");
		const api = asUser(member);
		const vault = `/v1/vaults/${owner.vaultId}`;
		await expectStatus(api.get(`${vault}/bootstrap`), 403);
		const id = crypto.randomUUID();
		await expectStatus(api.post(`${vault}/key-requests`, { id, publicKey: "A".repeat(564) }), 400);
		const transfer = await requestKey(owner, member, id);
		await expectStatus(asUser(owner).post(`${transfer.detail}/approve`, {
			envelope: { version: 1, algorithm: "rsa-oaep-sha256", ciphertext: "A".repeat(512) },
		}), 400);
		await expectStatus(transfer.approve(member), 403);
		await expectStatus(transfer.approve(owner), 200);
		const { envelopeJson } = await readJson<{ envelopeJson: string }>(transfer.state());
		expect(await clientOperation({
			op: "open", envelope: JSON.parse(envelopeJson),
			privateKey: transfer.receiver.privateKey, context: transfer.context,
		})).toBe(transfer.key);
		await expectStatus(transfer.complete(member), 200);
		expect(await readJson(api.get(`${vault}/bootstrap`))).toMatchObject({ wrappers: [{ userId: member.userId }] });
	});

	it("requires an enrolled manager to approve and the requester to complete", async () => {
		const owner = await createPlusOrganization();
		const manager = await joinOrganization(owner, "admin");
		const admin = await requestKey(owner, manager);
		const requester = await joinOrganization(owner, "member");
		const member = await requestKey(owner, requester);

		// Organization management and possession of the vault key are separate.
		await expectStatus(member.approve(manager), 403);
		expect(await readJson(member.state())).toMatchObject({ status: "pending", envelopeJson: null });
		await expectStatus(admin.approve(owner), 200);
		await expectStatus(admin.complete(manager), 200);
		await expectStatus(member.approve(manager), 200);
		await expectStatus(member.complete(manager), 403);
		const mismatch = member.complete(requester, { vaultId: owner.vaultId, userId: owner.userId });
		expect(await readJson(mismatch, 400)).toMatchObject({ error: "invalid_wrapper" });
		expect(await readJson(member.state())).toMatchObject({
			status: "approved", approvedBy: manager.userId, envelopeJson: expect.any(String),
		});

		await expectStatus(member.complete(requester), 200);
		expect(await readJson(member.state())).toMatchObject({ status: "completed", envelopeJson: null });
		expect(await readJson(asUser(manager).get(member.path))).toEqual({ requests: [] });
	});

	it("limits pending members to their own requests in both detail and list responses", async () => {
		const owner = await createPlusOrganization();
		const member = await joinOrganization(owner, "member");
		const first = await requestKey(owner, member);
		const second = await requestKey(owner, await joinOrganization(owner, "member"));
		await expectStatus(asUser(member).get(second.detail), 403);
		expect(await readJson(asUser(member).get(first.path))).toEqual({
			requests: [expect.objectContaining({ id: first.id })],
		});
		expect(await readJson(asUser(owner).get(first.path))).toMatchObject({
			requests: expect.arrayContaining([first.id, second.id].map(id => expect.objectContaining({ id }))),
		});
	});
});
