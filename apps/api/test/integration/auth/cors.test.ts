import { env } from "cloudflare:workers";
import { describe, expect, it } from "bun:test";
import { apiRequest, apiRequestFor } from "../../helpers/cloudflare/api";

const localOrigin = "http://localhost:4321";

function expectLocalCors(response: Response) {
	expect(response.headers.get("access-control-allow-origin")).toBe(localOrigin);
	expect(response.headers.get("access-control-allow-credentials")).toBe("true");
}

describe("auth CORS integration", () => {
	it("allows CORS requests from the local web dev origin", async () => {
		const response = await apiRequest("/health", { headers: { origin: localOrigin } });
		expect(response.status).toBe(200);
		expectLocalCors(response);
	});

	it("handles CORS preflight only for the local web dev origin", async () => {
		const preflight = (origin: string) => apiRequest("/v1/auth/get-session", {
			method: "OPTIONS", headers: { origin, "access-control-request-method": "GET" },
		});
		const allowed = await preflight(localOrigin);
		expect(allowed.status).toBe(204);
		expectLocalCors(allowed);
		const denied = await preflight("https://evil.example");
		expect(denied.status).toBe(204);
		expect(denied.headers.get("access-control-allow-origin")).toBeNull();
	});

	it("overrides the deployed origin in dev mode", async () => {
		const deployedOrigin = "https://synch.run";
		const request = apiRequestFor({ ...env, DEV_MODE: true, WWW_BASE_URL: deployedOrigin });
		const allowed = await request("/health", { headers: { origin: localOrigin } });
		expect(allowed.status).toBe(200);
		expectLocalCors(allowed);
		const denied = await request("/health", { headers: { origin: deployedOrigin } });
		expect(denied.status).toBe(200);
		expect(denied.headers.get("access-control-allow-origin")).toBeNull();
	});
});
