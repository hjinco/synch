import { describe, expect, it } from "bun:test";
import { apiRequest, bearerAuthorization, postJson, signUpAccount, signUpAndCreateVault } from "../../helpers/cloudflare/api";
import { testId } from "../../helpers/uuid";

function conflictingSessions(cookie: string, bearerCookie: string) {
	return { cookie, authorization: bearerAuthorization(bearerCookie) };
}

describe.each(["/api/auth", "/v1/auth"])("auth session integration through %s", authPath => {
	it("creates a session at sign-up and clears it at sign-out", async () => {
		const { sessionCookie: cookie, email, userId } = await signUpAccount();
		const getSession = () => apiRequest(`${authPath}/get-session`, { headers: { cookie } });
		const session = await getSession();
		expect(session.status).toBe(200);

		const list = await apiRequest(`${authPath}/organization/list`, { headers: { cookie } });
		expect(list.status).toBe(200);
		const organizations = await list.json<{ id: string }[]>();
		expect(organizations).toHaveLength(1);
		expect(organizations[0].id).toBeTruthy();
		expect(await session.json()).toMatchObject({
			user: { id: userId, email },
			session: { activeOrganizationId: organizations[0].id },
		});

		const signOut = await apiRequest(`${authPath}/sign-out`, postJson({}, { cookie }));
		expect(signOut.status).toBe(200);
		const signedOut = await getSession();
		expect(signedOut.status).toBe(200);
		expect(await signedOut.json()).toBeNull();
	});

	it("uses the bearer session when a conflicting browser cookie is also present", async () => {
		const browser = await signUpAccount();
		const bearer = await signUpAccount();
		const session = await apiRequest(`${authPath}/get-session`, {
			headers: conflictingSessions(browser.sessionCookie, bearer.sessionCookie),
		});
		expect(session.status).toBe(200);
		expect(await session.json()).toMatchObject({ user: { email: bearer.email } });
	});
});

it("issues sync tokens for the bearer session when a conflicting browser cookie is present", async () => {
	const browser = await signUpAccount();
	const bearer = await signUpAndCreateVault();
	const issued = await apiRequest("/v1/sync/token", postJson(
		{ vaultId: bearer.vaultId, localVaultId: testId("mobile-vault") },
		conflictingSessions(browser.sessionCookie, bearer.sessionCookie),
	));
	expect(issued.status).toBe(200);
	const result = await issued.json<{ token: string }>();
	expect(result.token).toBeTruthy();
	expect(result).toMatchObject({ vaultId: bearer.vaultId, syncFormatVersion: 2 });
});
