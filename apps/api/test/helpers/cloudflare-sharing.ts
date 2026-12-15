import { env } from "cloudflare:workers";
import { expect } from "vitest";
import type { VaultClientRequest } from "./vault-client.mjs";

export async function plus(organizationId: string) {
	await env.DB.prepare(
		"INSERT INTO polar_subscription (id, product_id, organization_id, polar_customer_id, polar_subscription_id, status, period_end) VALUES (?, 'test-plus-monthly', ?, ?, ?, 'active', ?)",
	)
		.bind(
			crypto.randomUUID(),
			organizationId,
			crypto.randomUUID(),
			crypto.randomUUID(),
			Date.now() + 86400000,
		)
		.run();
}

export async function clientOperation<T>(request: VaultClientRequest): Promise<T> {
	const client = (env as Env & { TEST_VAULT_CLIENT: Fetcher }).TEST_VAULT_CLIENT;
	const response = await client.fetch("https://client.test/", { method: "POST", body: JSON.stringify(request) });
	expect(response.ok).toBe(true);
	return response.json<T>();
}
