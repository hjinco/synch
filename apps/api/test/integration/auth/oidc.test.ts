import { env } from "cloudflare:workers";
import { describe, expect, it } from "bun:test";
import { apiRequestFor, cookieHeader, postJson, uniqueId } from "../../helpers/cloudflare/api";
import { apiOrigin, oidcFixture } from "./oidc-helpers";

describe("auth OIDC integration", () => {
	it("requests an authorization code with PKCE and the registered callback URL", async () => {
		const { authorize } = await oidcFixture();
		const { url } = await authorize();
		expect(url.searchParams.get("response_type")).toBe("code");
		expect(url.searchParams.get("scope")?.split(" ")).toContain("openid");
		expect(url.searchParams.get("code_challenge_method")).toBe("S256");
		expect(url.searchParams.get("redirect_uri")).toBe(`${apiOrigin}/v1/auth/callback/oidc`);
		expect(url.searchParams.get("nonce")).toBeTruthy();
	});

	it("exchanges the code with a PKCE verifier and creates a session for the asserted email", async () => {
		const { idp, signInUser } = await oidcFixture();
		const email = `${uniqueId("oidc-sign-up")}@idp.example`;
		expect((await signInUser({ email })).email).toBe(email);
		const params = idp.lastTokenRequest()?.params;
		expect(params?.get("grant_type")).toBe("authorization_code");
		expect(params?.get("code_verifier")).toBeTruthy();
	});

	it.each([
		{ name: "an unpublished signing key", claims: {}, key: "unpublished" },
		{ name: "a mismatched nonce", claims: { nonce: "wrong-nonce" }, key: "published" },
		{ name: "a mismatched issuer", claims: { iss: "https://other.idp.test" }, key: "published" },
	] as const)("rejects an id_token with $name", async ({ claims, key }) => {
		const { signIn, request } = await oidcFixture();
		const { callback, cookie } = await signIn(claims, key);
		expect(cookieHeader(callback)).not.toContain("better-auth.session_token=");
		const session = await request("/v1/auth/get-session", { headers: { cookie } });
		expect(session.status).toBe(200);
		expect(await session.json()).toBeNull();
	});

	it("allows OIDC but denies password sign-up for the same non-allowlisted email", async () => {
		const { request, signInUser } = await oidcFixture({
			...env, target: "community", DEV_MODE: true, EMAIL: undefined,
			AUTH_ALLOWED_EMAILS: "unrelated-allowlisted-user@example.com",
		});
		const email = `${uniqueId("oidc-allowlist-bypass")}@idp.example`;
		const password = await request("/v1/auth/sign-up/email", postJson({
			name: "Still Gated", email, password: "supersecret123",
		}));
		expect(password.status).toBe(403);
		expect(await password.json()).toMatchObject({ code: "SIGN_UP_EMAIL_NOT_ALLOWED" });
		expect((await signInUser({ email })).email).toBe(email);
	});

	it("leaves OIDC unreachable when the provider is unset", async () => {
		const request = apiRequestFor({
			...env, DEV_MODE: true,
			OIDC_DISCOVERY_URL: undefined, OIDC_CLIENT_ID: undefined, OIDC_CLIENT_SECRET: undefined,
		});
		const response = await request("/v1/auth/sign-in/social", postJson({
			provider: "oidc", callbackURL: `${apiOrigin}/dashboard`,
		}));
		expect(response.status).toBeGreaterThanOrEqual(400);
		const body = await response.json<{ url?: string }>().catch(() => null);
		expect(body?.url).toBeFalsy();
	});
});
