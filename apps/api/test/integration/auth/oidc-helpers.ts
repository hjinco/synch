import { env } from "cloudflare:workers";
import { expect, onTestFinished, vi } from "bun:test";
import { resetOidcDiagnosticsStateForTests } from "../../../src/server/modules/auth/oidc/diagnostics";
import { apiRequestFor, cookieHeader, postJson, uniqueId } from "../../helpers/cloudflare/api";
import { createFakeIdp, type FakeIdpClaimOverrides } from "../../helpers/fake-idp";
import { installFakeIdpFetch } from "./fake-idp-fetch";

export const apiOrigin = new URL(process.env.BETTER_AUTH_URL!).origin;

export function captureOidcDiagnostics() {
	resetOidcDiagnosticsStateForTests();
	const log = vi.spyOn(console, "error");
	onTestFinished(() => log.mockRestore());
	return () => log.mock.calls
		.filter(([message]) => message === "[api] oidc init diagnostic")
		.map(([, detail]) => detail);
}

export async function oidcFixture(
	bindings: Parameters<typeof apiRequestFor>[0] = { ...env, DEV_MODE: true },
	issuer = "https://fake-idp.test",
) {
	const idp = await createFakeIdp(issuer);
	installFakeIdpFetch(idp);
	const request = apiRequestFor({
		...bindings,
		OIDC_DISCOVERY_URL: idp.discoveryUrl,
		OIDC_CLIENT_ID: idp.clientId,
		OIDC_CLIENT_SECRET: "test-oidc-client-secret",
	});

	async function authorize() {
		const response = await request("/v1/auth/sign-in/social", postJson({
			provider: "oidc",
			callbackURL: `${apiOrigin}/dashboard`,
			errorCallbackURL: `${apiOrigin}/sign-in-error`,
		}));
		expect(response.status).toBe(200);
		const { url } = await response.json<{ url: string }>();
		return { url: new URL(url), cookie: cookieHeader(response) };
	}

	async function signIn(claims: FakeIdpClaimOverrides, key: "published" | "unpublished" = "published") {
		const { url, cookie } = await authorize();
		const state = url.searchParams.get("state");
		if (!state) throw new Error("Missing OIDC authorization state");
		const payload = {
			nonce: url.searchParams.get("nonce") ?? "",
			sub: uniqueId("oidc-sub"),
			...claims,
		};
		idp.tokenHandler = async () => {
			const token = key === "unpublished" ? await idp.signWithUnpublishedKey(payload) : await idp.signIdToken(payload);
			return { status: 200, body: idp.tokenResponse(token) };
		};
		const query = new URLSearchParams({ code: "fake-authorization-code", state });
		const callback = await request(`/v1/auth/callback/oidc?${query.toString()}`, {
			redirect: "manual", headers: { cookie },
		});
		return { callback, cookie };
	}

	async function signInUser(claims: FakeIdpClaimOverrides) {
		const { callback } = await signIn(claims);
		expect(callback.status).toBe(302);
		const session = await request("/v1/auth/get-session", { headers: { cookie: cookieHeader(callback) } });
		expect(session.status).toBe(200);
		const { user } = await session.json<{ user: { id: string; email: string } }>();
		expect(user.id).toBeTruthy();
		return user;
	}

	return { idp, request, authorize, signIn, signInUser };
}
