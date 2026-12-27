import { env } from "cloudflare:workers";
import { describe, expect, it } from "bun:test";
import { apiRequestFor, cookieHeader, postJson } from "../../helpers/cloudflare/api";
import { failDiscovery } from "./fake-idp-fetch";
import { captureOidcDiagnostics } from "./oidc-helpers";

const requestCount = 25;

function outage(mode: "reject" | "hang" = "reject") {
	const discoveryUrl = "https://fake-idp.test/.well-known/openid-configuration";
	const calls = failDiscovery(discoveryUrl, mode);
	const request = apiRequestFor({
		...env, DEV_MODE: true,
		OIDC_DISCOVERY_URL: discoveryUrl,
		OIDC_CLIENT_ID: "synch-test-client",
		OIDC_CLIENT_SECRET: "test-oidc-client-secret",
	});
	const signIn = () => request("/v1/auth/sign-in/social", postJson({ provider: "oidc" }));
	return { calls, request, signIn };
}

describe("OIDC init diagnostics during an IdP outage", () => {
	it("serves health checks and skips discovery for blob transfers", async () => {
		const diagnostics = captureOidcDiagnostics();
		const { request, calls } = outage();
		for (let i = 0; i < requestCount; i++) {
			await request(`/v1/vaults/outage-vault/blobs/outage-blob-${i}`);
		}
		const health = await request("/health");
		expect(health.status).toBe(200);
		expect(await health.json()).toMatchObject({ ok: true, service: "synch-api", version: expect.any(String) });
		// Allow deferred discovery attempts and rejections to reach the runner.
		await new Promise(resolve => setTimeout(resolve, 50));
		expect(calls()).toBe(0);
		expect(diagnostics()).toHaveLength(0);
	});

	it("bounds diagnostics across explicit OIDC requests during an outage", async () => {
		const diagnostics = captureOidcDiagnostics();
		const { signIn } = outage();
		for (let i = 0; i < requestCount; i++) {
			expect((await signIn()).status).toBe(503);
		}
		expect(diagnostics().length).toBeGreaterThanOrEqual(1);
		expect(diagnostics().length).toBeLessThanOrEqual(3);
	});

	it("keeps password sessions working when discovery hangs, and bounds the OIDC response", async () => {
		const { request, signIn } = outage("hang");
		const response = await request("/v1/auth/sign-up/email", postJson({
			email: `${crypto.randomUUID()}@example.com`, name: "Owner", password: "existing-password-123",
		}));
		expect(response.status).toBe(200);
		const session = await request("/v1/auth/get-session", { headers: { cookie: cookieHeader(response) } });
		expect(await session.json()).toMatchObject({ user: { name: "Owner" } });
		const oidc = await signIn();
		expect(oidc.status).toBe(503);
		expect(await oidc.json()).toMatchObject({ code: "OIDC_UNAVAILABLE" });
	}, 10_000);
});
