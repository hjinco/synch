import { env } from "cloudflare:workers";
import { expect, it } from "bun:test";
import { apiRequestFor } from "../../helpers/cloudflare/api";

it.each(["/signin", "/signup/"])("renders OIDC-only %s before JavaScript runs", async (path) => {
	const request = apiRequestFor({
		...env,
		AUTH_EMAIL_PASSWORD: "disabled",
		OIDC_DISCOVERY_URL: "https://issuer.example/.well-known/openid-configuration",
		OIDC_CLIENT_ID: "private-client-id",
		OIDC_CLIENT_SECRET: "private-client-secret",
		OIDC_PROVIDER_NAME: "Company <SSO>",
	});
	const response = await request(path);
	expect(response.status).toBe(200);
	expect(response.headers.get("cache-control")).toBe("no-store");
	const html = await response.text();
	expect(html).toContain(">Continue with Company &lt;SSO&gt;<");
	expect(html).not.toContain('type="password"');
	expect(html).not.toMatch(/private-client-|issuer\.example/);
	const scripts = html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) ?? [];
	expect(scripts.length).toBeGreaterThan(0);
	for (const script of scripts) {
		expect(script).toMatch(/^<script\b[^>]*\ssrc="\/assets\/[^"]+\.js"[^>]*><\/script>$/);
	}
});

it("localizes the first response and honors the explicit language", async () => {
	const request = apiRequestFor(env);
	const init = { headers: { "accept-language": "de;q=0.4, ko-KR;q=0.9" } };
	for (const [path, locale] of [["/signin", "ko"], ["/signup?lang=ja", "ja"]]) {
		const html = await (await request(path, init)).text();
		expect(html).toContain(`<html lang="${locale}"`);
		expect(html).toContain('type="password"');
		expect(html).toMatch(/<form[^>]*method="post"/);
		expect(html).toMatch(/<button(?=[^>]*type="submit")(?=[^>]*disabled)[^>]*>/);
	}
});

it("keeps a device link on the browser origin when the public auth URL differs", async () => {
	const device = new URL("/device?user_code=ABCD1234", process.env.BETTER_AUTH_URL);
	const query = new URLSearchParams({ lang: "en", return_to: device.href });
	const request = apiRequestFor({ ...env, BETTER_AUTH_URL: "https://canonical.example" });
	const response = await request(`/signin?${query.toString()}`);
	expect(response.status).toBe(200);
	const html = await response.text();
	expect(html).toContain(`href="/signup?lang=en&amp;return_to=${encodeURIComponent(device.href)}"`);
});
