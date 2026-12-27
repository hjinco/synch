import { env } from "cloudflare:workers";
import { describe, expect, it } from "bun:test";
import { apiRequestFor, postJson } from "../../helpers/cloudflare/api";

describe.each(["google", "github"] as const)("Cloudflare %s credentials", (provider) => {
	it.each([
		[undefined, undefined, false],
		["client-id", undefined, false],
		[undefined, "client-secret", false],
		["client-id", " ", false],
		[" client-id ", " client-secret ", true],
	] as const)("enables the provider only with both credentials (%s, %s)", async (id, secret, enabled) => {
		const request = apiRequestFor({
			...env,
			target: "community",
			AUTH_ALLOWED_EMAILS: "owner@example.com",
			GOOGLE_CLIENT_ID: provider === "google" ? id : undefined,
			GOOGLE_CLIENT_SECRET: provider === "google" ? secret : undefined,
			GITHUB_CLIENT_ID: provider === "github" ? id : undefined,
			GITHUB_CLIENT_SECRET: provider === "github" ? secret : undefined,
		});
		const response = await request("/signin");
		expect(response.status).toBe(200);
		const html = await response.text();
		expect(html.includes(">Continue with Google<")).toBe(provider === "google" && enabled);
		expect(html.includes(">Continue with GitHub<")).toBe(provider === "github" && enabled);
		const signIn = await request("/v1/auth/sign-in/social", postJson({ provider, disableRedirect: true }));
		expect(signIn.status).toBe(enabled ? 200 : 404);
		if (enabled) {
			const body = await signIn.json() as { url: string };
			expect(new URL(body.url).searchParams.get("client_id")).toBe("client-id");
		}
	});
});

it("enables Google and GitHub together without publishing their credentials", async () => {
	const request = apiRequestFor({
		...env,
		target: "community",
		AUTH_ALLOWED_EMAILS: "owner@example.com",
		GOOGLE_CLIENT_ID: "google-client", GOOGLE_CLIENT_SECRET: "google-secret",
		GITHUB_CLIENT_ID: "github-client", GITHUB_CLIENT_SECRET: "github-secret",
	});
	const response = await request("/signin");
	const html = await response.text();
	expect(html).toContain(">Continue with Google<");
	expect(html).toContain(">Continue with GitHub<");
	expect(html).not.toMatch(/(?:google|github)-(?:client|secret)/);
});
