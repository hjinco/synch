import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "bun:test";
import { createDb } from "../../../src/deploy/runtimes/cloudflare/app-db";
import * as s from "../../../src/server/db/d1";
import { openSyncSocket } from "../../helpers/cloudflare/socket";
import {
	blobApi,
	cookieHeader,
	apiRequestFor,
	asUser,
	createTestApiClient,
	expectStatus,
	issueSyncToken,
	postJson,
	readJson,
	signUpAccount,
	uniqueId,
} from "../../helpers/cloudflare/api";
import { addOrganizationMember, createPlusOrganization } from "../../helpers/cloudflare/sharing";
import { testId } from "../../helpers/uuid";
import { oidcFixture } from "./oidc-helpers";

function community(email: string) {
	return { ...env, target: "community" as const, AUTH_ALLOWED_EMAILS: email };
}

function deleteAccount(request: ReturnType<typeof apiRequestFor>, account: { sessionCookie: string; email: string; userId: string }) {
	return createTestApiClient(request).asUser(account).delete("/v1/account", {
		confirmUserId: account.userId, confirmEmail: account.email,
	});
}

describe("account deletion on D1", () => {
	it("requires a browser login, trusted origin and explicit confirmation for the signed-in user", async () => {
		const { email, sessionCookie: cookie, userId } = await signUpAccount();
		const request = apiRequestFor(community(email));
		const remove = (body: unknown, headers: Record<string, string> = {}) => request("/v1/account", {
			...postJson(body, { cookie, ...headers }), method: "DELETE",
		});
		const unsigned = await request("/v1/account/deletion");
		expect(unsigned.status).toBe(401);
		expect(unsigned.headers.get("Cache-Control")).toBe("no-store");
		const status = await request("/v1/account/deletion", { headers: { cookie } });
		expect(status.headers.get("Cache-Control")).toBe("no-store");
		expect(await status.json()).toMatchObject({ userId, canDelete: true, joinedOrganizationCount: 0 });
		const confirmed = { confirmUserId: userId, confirmEmail: email };
		expect((await remove(confirmed, { origin: "https://untrusted.example" })).status).toBe(403);
		expect((await remove(confirmed, { authorization: "Bearer test" })).status).toBe(403);
		expect((await remove({ ...confirmed, userId: "other" })).status).toBe(400);
		expect((await remove({ confirmEmail: email })).status).toBe(400);
		expect((await remove({ confirmUserId: userId })).status).toBe(400);
		const wrongEmail = await remove({ ...confirmed, confirmEmail: "other@test.invalid" });
		expect(wrongEmail.status).toBe(400);
		expect(await wrongEmail.json()).toMatchObject({ error: "email_mismatch" });
	});

	it("keeps older sessions signed in but requires a fresh login before deleting", async () => {
		const { email, password, sessionCookie: cookie, userId } = await signUpAccount();
		const request = apiRequestFor(community(email));
		const db = createDb(env.DB);
		await db.update(s.session).set({ createdAt: new Date(Date.now() - 3600000) }).where(eq(s.session.userId, userId));
		const status = await request("/v1/account/deletion", { headers: { cookie } });
		expect(await status.json()).toMatchObject({ canDelete: false, requiresReauthentication: true });
		const remove = (sessionCookie: string) => deleteAccount(request, { sessionCookie, userId, email });
		const blocked = await remove(cookie);
		expect(blocked.status).toBe(401);
		expect(await blocked.json()).toMatchObject({ error: "reauthentication_required" });
		expect(blocked.headers.getSetCookie()).toEqual([]);
		const session = await request("/v1/auth/get-session", { headers: { cookie } });
		expect(await session.json()).toMatchObject({ user: { id: userId } });

		const logout = await request("/v1/auth/sign-out", postJson({}, { cookie }));
		expect(logout.status).toBe(200);
		const login = await request("/v1/auth/sign-in/email", postJson({ email, password }));
		expect(login.status).toBe(200);
		const deleted = await remove(cookieHeader(login));
		expect(deleted.status).toBe(204);
		expect(deleted.headers.getSetCookie()).toContainEqual(expect.stringMatching(/last_used_login_method=;.*max-age=0/i));
	});

	it("disconnects the departing user and preserves access to the other organization's vault", async () => {
		const owner = await createPlusOrganization();
		const account = await signUpAccount();
		const db = createDb(env.DB);
		await addOrganizationMember(owner.organizationId, account.userId, "admin");
		await db.insert(s.vaultMembership).values({ userId: account.userId, vaultId: owner.vaultId, status: "active" });
		const { token } = await issueSyncToken(account.sessionCookie, owner.vaultId, testId("departing"));
		const endpoint = "/v1/vaults/" + owner.vaultId;
		const { closed } = await openSyncSocket(owner.vaultId, token);
		const request = apiRequestFor(community(account.email));
		const result = await deleteAccount(request, account);
		expect(result.status).toBe(204);
		expect(result.headers.get("set-cookie")).toMatch(/session_token=;.*max-age=0/i);
		expect((await closed).code).toBe(1012);
		await expectStatus(blobApi(owner.vaultId, token).get(testId("old-blob")), 403);
		await expectStatus(asUser(owner).get(endpoint + "/bootstrap"), 200);
		expect(await db.select().from(s.sharingRevocation).where(eq(s.sharingRevocation.vaultId, owner.vaultId))).toEqual([]);
		expect(await db.select().from(s.account).where(eq(s.account.userId, account.userId))).toEqual([]);
	});

	it("uses stored subscriptions without a Polar token and waits for expiry", async () => {
		const account = await signUpAccount();
		const request = apiRequestFor({ ...env, POLAR_ACCESS_TOKEN: "" });
		const check = () => request("/v1/account/deletion", { headers: { cookie: account.sessionCookie } });
		const remove = () => deleteAccount(request, account);
		const db = createDb(env.DB);
		const [member] = await db.select().from(s.member).where(eq(s.member.userId, account.userId));
		const id = crypto.randomUUID();
		await db.insert(s.polarSubscription).values({
			id, organizationId: member.organizationId, polarSubscriptionId: id, polarCustomerId: "customer",
			productId: "plan", status: "active", cancelAtPeriodEnd: true, periodEnd: new Date(Date.now() + 600000),
		});
		expect(await readJson(check())).toMatchObject({ canDelete: false, organizations: [
			{ subscription: { status: "active", cancelAtPeriodEnd: true } },
		] });
		expect((await remove()).status).toBe(409);
		await db.update(s.polarSubscription).set({ status: "canceled", periodEnd: new Date(0) })
			.where(eq(s.polarSubscription.id, id));
		expect((await remove()).status).toBe(204);
	});

	it("accepts a fresh OIDC login on a passwordless server", async () => {
		const email = uniqueId("oidc-delete") + "@example.com";
		const { signIn, request } = await oidcFixture({ ...community(email), AUTH_EMAIL_PASSWORD: "disabled" });
		const { callback } = await signIn({ email, email_verified: true });
		const cookie = cookieHeader(callback);
		const status = await request("/v1/account/deletion", { headers: { cookie } });
		const { userId } = await status.json<{ userId: string }>();
		await expectStatus(deleteAccount(request, { sessionCookie: cookie, userId, email }), 204);
		expect(await readJson(request("/v1/auth/get-session", { headers: { cookie } }))).toBeNull();
	});
});
