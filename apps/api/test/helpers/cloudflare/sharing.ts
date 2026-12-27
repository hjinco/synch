import { expect } from "bun:test";
import { env } from "cloudflare:workers";
import { createDb } from "../../../src/deploy/runtimes/cloudflare/app-db";
import { member, polarSubscription } from "../../../src/server/db/d1";
import { asUser, expectStatus, signUpAccount, signUpAndCreateVault } from "./api";
import { createSharingClient } from "../sharing";
import type { runVaultClient } from "../vault-client.mjs";

export async function addSubscription({
	organizationId,
	productId = "test-plus-monthly",
	status = "active",
	periodEnd = Date.now() + 86_400_000,
}: { organizationId: string; productId?: string; status?: string; periodEnd?: number }) {
	await createDb(env.DB).insert(polarSubscription).values({
		id: crypto.randomUUID(), organizationId, productId, status, periodEnd: new Date(periodEnd),
		polarCustomerId: crypto.randomUUID(), polarSubscriptionId: crypto.randomUUID(),
	});
}

export async function createPlusOrganization() {
	const owner = await signUpAndCreateVault();
	await addSubscription({ organizationId: owner.organizationId });
	return owner;
}

export async function addOrganizationMember(organizationId: string, userId: string, role: "member" | "admin" = "member") {
	await createDb(env.DB).insert(member).values({ id: crypto.randomUUID(), organizationId, userId, role, createdAt: new Date() });
}

export async function verifiedAccount() {
	const account = await signUpAccount();
	await env.DB.prepare("UPDATE user SET email_verified=1 WHERE id=?").bind(account.userId).run();
	return account;
}

export const clientOperation: typeof runVaultClient = async request => {
	const client = (env as Env & { TEST_VAULT_CLIENT: Fetcher }).TEST_VAULT_CLIENT;
	const response = await client.fetch("https://client.test/", { method: "POST", body: JSON.stringify(request) });
	expect(response.ok).toBe(true);
	return response.json<Awaited<ReturnType<typeof runVaultClient>>>();
};

export const { invite, requestKey, enroll, shareVault } = createSharingClient(asUser, clientOperation);

export async function joinOrganization(owner: Awaited<ReturnType<typeof createPlusOrganization>>, role: "member" | "admin") {
	const recipient = await verifiedAccount();
	const { respond } = await invite(owner, recipient, role);
	await expectStatus(respond("accept"), 200);
	return recipient;
}
