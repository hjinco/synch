import { onTestFinished } from "bun:test";
import type { FakeIdp } from "../../helpers/fake-idp";

type Handler = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

function endpoint(input: RequestInfo | URL) {
	const url = new URL(input instanceof Request ? input.url : String(input));
	return url.origin + url.pathname;
}

// Only intercept this issuer's endpoints. Multiple tenants can coexist in one test.
function intercept(routes: Record<string, Handler>) {
	const original = globalThis.fetch;
	globalThis.fetch = ((input, init) => {
		const handle = routes[endpoint(input)];
		return handle ? handle(input, init) : original(input, init);
	}) as typeof fetch;
	onTestFinished(() => { globalThis.fetch = original; });
}

export function installFakeIdpFetch(idp: FakeIdp) {
	intercept({
		[endpoint(idp.discoveryUrl)]: async () => Response.json(idp.discoveryDocument()),
		[endpoint(idp.jwksUrl)]: async () => Response.json(await idp.jwks()),
		[endpoint(idp.tokenUrl)]: async (input, init) => {
			const request = new Request(input instanceof URL ? input.href : input, init);
			const { status, body } = await idp.handleTokenRequest(await request.text());
			return Response.json(body, { status });
		},
	});
}

export function failDiscovery(url: string, mode: "reject" | "hang") {
	let calls = 0;
	intercept({
		[endpoint(url)]: async () => {
			calls++;
			if (mode === "hang") return new Promise<Response>(() => {});
			throw new TypeError(`fake IdP outage: simulated network failure for ${url}`);
		},
	});
	return () => calls;
}
