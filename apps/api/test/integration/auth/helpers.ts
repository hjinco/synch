import { expect, vi } from "bun:test";
import { resetOidcDiagnosticsStateForTests } from "../../../src/server/modules/auth/oidc/diagnostics";

import type { ManagedEnv } from "../../../src/deploy/targets/cloudflare-managed/config";
import { createManagedApp } from "../../../src/deploy/targets/cloudflare-managed/worker";

import { createCommunityApp } from "../../../src/deploy/targets/cloudflare-community/worker";

export type RuntimeTestEnv = ManagedEnv & { target?: "managed" | "community" };

export function expectDeviceVerificationUrl(value: string | undefined): URL {
	expect(value).toBeTruthy();
	const url = new URL(value ?? "");
	const apiBaseUrl = new URL(process.env.BETTER_AUTH_URL ?? "");

	expect(url.origin).toBe(apiBaseUrl.origin);
	expect(url.pathname).toBe("/device");

	return url;
}

export function apiAuthPageHeaders(): Record<string, string> {
	const origin = new URL(process.env.BETTER_AUTH_URL ?? "").origin;
	return {
		origin,
		referer: `${origin}/device`,
	};
}

export async function requestWithEnv(
	path: string,
	testEnv: RuntimeTestEnv,
	init: RequestInit = {},
): Promise<Response> {
	const url = new URL(path, process.env.BETTER_AUTH_URL);
	const headers = new Headers(init.headers ?? {});
	if (!headers.has("origin")) {
		headers.set("origin", url.origin);
	}
	if (!headers.has("referer")) {
		headers.set("referer", `${url.origin}/`);
	}

	const request = new Request(url.toString(), {
		...init,
		headers,
	});

	const createApp = testEnv.target === "community" ? createCommunityApp : createManagedApp;
	return await createApp(testEnv, request).fetch(request);
}

// Bundled ESM exports are immutable. Observe the actual diagnostic sink.
export function captureOidcDiagnostics() {
	resetOidcDiagnosticsStateForTests();
	const log = vi.spyOn(console, "error");
	return {
		entries: () => log.mock.calls.filter(([message]) => message === "[api] oidc init diagnostic").map(([, detail]) => detail),
		restore: () => log.mockRestore(),
	};
}
