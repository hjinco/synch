import { env } from "cloudflare:workers";
import { describe, expect, it } from "bun:test";
import { apiRequestFor, cookieHeader, postJson, uniqueId } from "../../helpers/cloudflare/api";
import { recordingEmail } from "../../helpers/cloudflare/bindings";
import { captureOidcDiagnostics } from "./oidc-helpers";

const password = "supersecret123";
const sessionCookie = "better-auth.session_token=";

function signUp(email: string, callbackURL?: string) {
	return postJson({ name: "Test User", email, password, callbackURL });
}

async function expectSignedIn(response: Response) {
	expect(response.status).toBe(200);
	expect((await response.json<{ token: string }>()).token).toBeTruthy();
	expect(cookieHeader(response)).toContain(sessionCookie);
}

describe("managed email authentication", () => {
	it.each(["/v1/auth/verify-email", "/api/auth/verify-email", "/verify-email"])(
		"verifies managed email and signs in through %s",
		async path => {
			const mail = recordingEmail();
			const sender = "Synch <noreply@example.com>";
			const request = apiRequestFor({
				...env, EMAIL: mail, AUTH_EMAIL_FROM: sender, WWW_BASE_URL: "https://synch.run",
			});
			const email = `${uniqueId("managed-auth")}@example.com`;
			const callbackURL = "https://synch.run/dashboard";
			const registered = await request("/v1/auth/sign-up/email", signUp(email, callbackURL));
			expect(registered.status).toBe(200);
			expect(await registered.json()).toMatchObject({ token: null });
			expect(cookieHeader(registered)).not.toContain(sessionCookie);
			expect(registered.headers.get("set-cookie") ?? "").not.toContain("last_used_login_method");

			expect(mail.sent).toHaveLength(1);
			const [message] = mail.sent;
			expect(message).toMatchObject({ from: sender, to: email });
			expect(message.subject).toBeTruthy();
			expect(message.text).toContain("/verify-email?token=");
			expect(message.text).toContain(`callbackURL=${encodeURIComponent(callbackURL)}`);
			expect(message.html).toContain("/verify-email?token=");

			const link = extractVerificationUrl(message.text ?? "");
			expect(link.pathname).toBe("/v1/auth/verify-email");
			const verified = await request(path + link.search, { redirect: "manual" });
			expect(verified.status).toBe(302);
			expect(verified.headers.get("location")).toBe(callbackURL);
			expect(verified.headers.get("set-cookie")).toContain("better-auth.last_used_login_method=email");
			await expectSignedIn(await request("/v1/auth/sign-in/email", postJson({ email, password })));
		},
	);

	it("allows sign-up without an allowlist but rejects valid credentials after password login is disabled", async () => {
		const email = `${uniqueId("password-toggle")}@example.com`;
		const bindings = { ...env, DEV_MODE: true, AUTH_ALLOWED_EMAILS: undefined };
		const enabled = apiRequestFor(bindings);
		await expectSignedIn(await enabled("/v1/auth/sign-up/email", signUp(email)));

		const disabled = apiRequestFor({ ...bindings, AUTH_EMAIL_PASSWORD: "disabled" });
		const response = await disabled("/v1/auth/sign-in/email", postJson({ email, password }));
		expect(response.status).toBeGreaterThanOrEqual(400);
		expect(cookieHeader(response)).not.toContain(sessionCookie);
	});
});

describe("self-hosted password sign-up", () => {
	const community = { ...env, target: "community" as const, EMAIL: undefined };

	it("boots without an allowlist when passwords are disabled", async () => {
		const request = apiRequestFor({
			...community, DEV_MODE: true, AUTH_ALLOWED_EMAILS: undefined, AUTH_EMAIL_PASSWORD: "disabled",
		});
		expect((await request("/health")).status).toBe(200);
	});

	it.each([
		{ name: "missing", value: undefined, dev: false },
		{ name: "blank", value: "   ", dev: false },
		{ name: "missing in dev mode", value: undefined, dev: true },
	])("requires an allowlist when it is $name", async ({ value, dev }) => {
		const request = apiRequestFor({ ...community, AUTH_ALLOWED_EMAILS: value, DEV_MODE: dev });
		await expect(request("/health")).rejects.toThrow("AUTH_ALLOWED_EMAILS is required");
	});

	it("matches a trimmed, case-insensitive allowlist and signs in without an email binding", async () => {
		const email = `${uniqueId("allowed")}@example.com`;
		const request = apiRequestFor({ ...community, AUTH_ALLOWED_EMAILS: ` OTHER@example.com, ${email.toUpperCase()} ` });
		await expectSignedIn(await request("/v1/auth/sign-up/email", signUp(email)));
	});

	it.each(["JSON", "form"])("rejects a non-allowlisted %s sign-up without logging the email", async format => {
		const diagnostics = captureOidcDiagnostics();
		const email = `${uniqueId("denied")}@example.com`;
		const request = apiRequestFor({ ...community, AUTH_ALLOWED_EMAILS: " OTHER@example.com, OWNER@example.com " });
		const init = format === "JSON" ? signUp(email) : {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ name: "Test User", email, password }).toString(),
		};
		const response = await request("/v1/auth/sign-up/email", init);
		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({ code: "SIGN_UP_EMAIL_NOT_ALLOWED" });
		expect(cookieHeader(response)).not.toContain(sessionCookie);
		const entries = diagnostics();
		expect(entries).toMatchObject([{ code: "SIGN_UP_EMAIL_NOT_ALLOWED", method: "email-password" }]);
		expect(JSON.stringify(entries)).not.toContain(email);
	});
});

function extractVerificationUrl(text: string): URL {
	const match = text.match(/https?:\/\/\S+/);
	if (!match) {
		throw new Error("verification email did not contain an absolute URL");
	}

	return new URL(match[0]);
}
