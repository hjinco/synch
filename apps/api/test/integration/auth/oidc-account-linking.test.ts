import { env } from "cloudflare:workers";
import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "bun:test";
import { createDb } from "../../../src/deploy/runtimes/cloudflare/app-db";
import * as schema from "../../../src/server/db/d1";
import { cookieHeader, postJson, uniqueId } from "../../helpers/cloudflare/api";
import { apiOrigin, oidcFixture } from "./oidc-helpers";

function communityOidc({ allowedEmail = "owner@example.com", issuer }: { allowedEmail?: string; issuer?: string } = {}) {
	return oidcFixture({ ...env, target: "community", AUTH_ALLOWED_EMAILS: allowedEmail }, issuer);
}

function usersByEmail(email: string) {
	return createDb(env.DB).select().from(schema.user).where(eq(schema.user.email, email));
}

function accountsBySubject(issuer: string, sub: string) {
	return createDb(env.DB).select().from(schema.account).where(and(
		eq(schema.account.providerId, "oidc"),
		eq(schema.account.accountId, JSON.stringify([issuer, sub])),
	));
}

async function passwordAccount(email: string) {
	const fixture = await communityOidc({ allowedEmail: email });
	const signUp = await fixture.request("/v1/auth/sign-up/email", postJson({
		name: "Pre-registered account", email, password: "supersecret123",
	}));
	expect(signUp.status).toBe(200);
	const users = await usersByEmail(email);
	expect(users).toMatchObject([{ emailVerified: false }]);
	return { ...fixture, userId: users[0].id };
}

describe("OIDC account linking", () => {
	it("links a verified identity to the existing password user and verifies that same row", async () => {
		const email = `${uniqueId("victim")}@example.com`;
		const { idp, signInUser, userId } = await passwordAccount(email);
		const sub = uniqueId("oidc-sub");
		const user = await signInUser({ sub, email, email_verified: true });

		expect(user.id).toBe(userId);
		expect(await accountsBySubject(idp.issuer, sub)).toMatchObject([{ userId }]);
		expect(await usersByEmail(email)).toMatchObject([{ id: userId, emailVerified: true }]);
	});

	it("keeps identical subjects from different issuer paths in separate accounts", async () => {
		const origin = `https://${uniqueId("tenant-host")}.idp.test`;
		const sub = uniqueId("shared-subject");
		const users: string[] = [];
		for (const tenant of ["tenant-a", "tenant-b"]) {
			const { idp, signInUser } = await communityOidc({ issuer: `${origin}/${tenant}` });
			const email = `${uniqueId(tenant)}@example.com`;
			const user = await signInUser({ sub, email });
			expect(user.email).toBe(email);
			users.push(user.id);
			expect(await accountsBySubject(idp.issuer, sub)).toMatchObject([{ userId: user.id }]);
		}
		expect(users[0]).not.toBe(users[1]);
	});

	it("recognizes a migrated account by issuer and subject even when the email changes", async () => {
		const { idp, signInUser } = await communityOidc({ issuer: `https://${uniqueId("migration")}.idp.test/tenant` });
		const sub = uniqueId("migration-sub");
		const userId = uniqueId("existing-user");
		await createDb(env.DB).insert(schema.user).values({
			id: userId, name: "Existing user", email: `${userId}@example.com`, emailVerified: true,
		});
		await env.DB.prepare(
			"INSERT INTO account (id, provider_id, account_id, user_id, updated_at) VALUES (?, 'oidc', json_array(?, ?), ?, ?)",
		).bind(uniqueId("account"), idp.issuer, sub, userId, Date.now()).run();

		const user = await signInUser({ sub, email: `${uniqueId("changed")}@example.com` });
		expect(user.id).toBe(userId);
	});

	it("creates a fresh user for an OIDC identity with no matching local row", async () => {
		const { idp, signInUser } = await communityOidc();
		const email = `${uniqueId("fresh-oidc")}@idp.example`;
		const sub = uniqueId("oidc-sub");
		const user = await signInUser({ sub, email, email_verified: true });
		expect(await usersByEmail(email)).toMatchObject([{ id: user.id }]);
		expect(await accountsBySubject(idp.issuer, sub)).toMatchObject([{ providerId: "oidc", userId: user.id }]);
	});

	it.each(["existing", "new"])("rejects an unverified OIDC email for a %s account", async kind => {
		const email = `${uniqueId("unverified")}@example.com`;
		const existing = kind === "existing";
		const { idp, signIn } = existing ? await passwordAccount(email) : await communityOidc();
		const sub = uniqueId("oidc-sub");
		const { callback } = await signIn({ sub, email, email_verified: false });
		const location = callback.headers.get("location");
		expect(location).toBeTruthy();
		const error = new URL(location!, apiOrigin).searchParams.get("error");
		expect(error).toBeTruthy();
		expect(cookieHeader(callback)).not.toContain("session_token");
		expect(await accountsBySubject(idp.issuer, sub)).toHaveLength(0);
		if (existing) {
			expect(await usersByEmail(email)).toMatchObject([{ emailVerified: false }]);
		} else {
			expect(error).toBe("email_not_verified");
			expect(await usersByEmail(email)).toHaveLength(0);
		}
	});
});
