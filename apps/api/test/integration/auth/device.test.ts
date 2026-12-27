import { expect, it } from "bun:test";
import { apiRequest, postJson, signUpAccount, signUpAndCreateVault } from "../../helpers/cloudflare/api";
import { testId } from "../../helpers/uuid";

const clientId = "synch-obsidian-plugin";
const origin = new URL(process.env.BETTER_AUTH_URL!).origin;
const browser = { origin, referer: `${origin}/device` };
const plugin = { origin: "null", "sec-fetch-site": "cross-site" };

function exchange(authPath: string, deviceCode: string, headers?: Record<string, string>) {
	return apiRequest(`${authPath}/device/token`, postJson({
		grant_type: "urn:ietf:params:oauth:grant-type:device_code",
		device_code: deviceCode,
		client_id: clientId,
	}, headers));
}

async function requestCode(authPath: string, headers?: Record<string, string>) {
	const response = await apiRequest(`${authPath}/device/code`, postJson({ client_id: clientId }, headers));
	expect(response.status).toBe(200);
	const code = await response.json<{
		device_code: string;
		user_code: string;
		verification_uri: string;
		verification_uri_complete: string;
		expires_in: number;
		interval: number;
	}>();
	expect(code.device_code).toBeTruthy();
	expect(code.user_code).toBeTruthy();
	for (const uri of [code.verification_uri, code.verification_uri_complete]) {
		expect(new URL(uri)).toMatchObject({ origin, pathname: "/device" });
	}
	expect(new URL(code.verification_uri_complete).searchParams.get("user_code")).toBe(code.user_code);
	expect(code.expires_in).toBeGreaterThan(0);
	expect(code.interval).toBeGreaterThan(0);
	return code;
}

async function decide(authPath: string, userCode: string, cookie: string, decision: "approve" | "deny") {
	const device = `${authPath}/device`;
	const path = `${device}?user_code=${encodeURIComponent(userCode)}`;
	const pending = await apiRequest(path, { headers: { ...browser, cookie } });
	expect(pending.status).toBe(200);
	expect(await pending.json()).toMatchObject({ status: "pending", client_id: clientId });

	const result = await apiRequest(`${device}/${decision}`, postJson({ userCode }, { ...browser, cookie }));
	expect(result.status).toBe(200);
	expect(await result.json()).toMatchObject({ success: true });

	const updated = await apiRequest(path, { headers: browser });
	expect(updated.status).toBe(200);
	expect(await updated.json()).toMatchObject({ status: decision === "approve" ? "approved" : "denied" });
}

it.each(["/api/auth", "/v1/auth"])("supports device approval through %s", async authPath => {
	const code = await requestCode(authPath, plugin);
	const { sessionCookie, vaultId } = await signUpAndCreateVault();
	await decide(authPath, code.user_code, sessionCookie, "approve");

	const response = await exchange(authPath, code.device_code, plugin);
	expect(response.status).toBe(200);
	const token = await response.json<{ access_token: string; expires_in: number }>();
	expect(token.access_token).toBeTruthy();
	expect(token.expires_in).toBeGreaterThan(0);

	const sync = await apiRequest("/v1/sync/token", postJson(
		{ vaultId, localVaultId: testId("obsidian-local-vault") },
		{ authorization: `Bearer ${token.access_token}` },
	));
	expect(sync.status).toBe(200);
	const issued = await sync.json<{ token: string }>();
	expect(issued.token).toBeTruthy();
	expect(issued).toMatchObject({ vaultId, syncFormatVersion: 2 });
});

it("denies the token exchange after the user rejects the device", async () => {
	const { sessionCookie } = await signUpAccount();
	const code = await requestCode("/v1/auth");
	await decide("/v1/auth", code.user_code, sessionCookie, "deny");
	const denied = await exchange("/v1/auth", code.device_code);
	expect(denied.status).toBe(400);
	expect(await denied.json()).toMatchObject({ error: "access_denied" });
});

it("distinguishes an unknown verification code from an unknown device grant", async () => {
	const invalid = await apiRequest("/v1/auth/device?user_code=NOTREAL00", { headers: browser });
	expect(invalid.status).toBe(400);
	expect(await invalid.json()).toMatchObject({ error: "invalid_request" });

	const token = await exchange("/v1/auth", "missing-device-code");
	expect(token.status).toBe(400);
	expect(await token.json()).toMatchObject({ error: "invalid_grant" });
});
