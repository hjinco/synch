import { cloudflareTests } from "@synch/cloudflare-test";
import { runVaultClient, type VaultClientRequest } from "./helpers/vault-client.mjs";

await cloudflareTests({
	filter: /\/test\/integration\/.*\.test\.ts$/,
	configPath: "./test/wrangler.jsonc",
	migrationsDir: "./drizzle",
	serviceBindings: {
		TEST_VAULT_CLIENT: async request => Response.json(
			await runVaultClient(await request.json() as VaultClientRequest),
		),
	},
	bindings: {
		BETTER_AUTH_URL: process.env.BETTER_AUTH_URL ?? "http://127.0.0.1:8787",
		POLAR_PLUS_MONTHLY_PRODUCT_ID: "test-plus-monthly",
		WWW_BASE_URL: process.env.WWW_BASE_URL ?? "http://localhost:4321",
		BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET ?? "local-test-better-auth-secret-that-is-long-enough",
		SYNC_TOKEN_SECRET: process.env.SYNC_TOKEN_SECRET ?? "local-test-sync-token-secret-that-is-long-enough",
		DEV_MODE: false,
		AUTH_EMAIL_FROM: "Synch <noreply@example.com>",
	},
});
