import path from "node:path";
import { runVaultClient, type VaultClientRequest } from "./test/helpers/vault-client.mjs";

import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { config as loadEnv } from "dotenv";
import { defineConfig } from "vitest/config";

loadEnv({ path: "./.env" });

export default defineConfig({
	plugins: [
		cloudflareTest(async () => {
			const migrations = await readD1Migrations(path.join(__dirname, "drizzle"));

			return {
				wrangler: {
					configPath: "./wrangler.jsonc",
					environment: "managed",
				},
				miniflare: {
					serviceBindings: {
						TEST_VAULT_CLIENT: async (request) => Response.json(
							await runVaultClient(await request.json() as VaultClientRequest),
						),
					},
					d1Databases: {
						DB: "00000000-0000-0000-0000-000000000001",
					},
					bindings: {
						BETTER_AUTH_URL: process.env.BETTER_AUTH_URL ?? "http://127.0.0.1:8787",
                        POLAR_PLUS_MONTHLY_PRODUCT_ID: "test-plus-monthly",
						WWW_BASE_URL: process.env.WWW_BASE_URL ?? "http://localhost:4321",
						BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET,
						SYNC_TOKEN_SECRET: process.env.SYNC_TOKEN_SECRET,
						DEV_MODE: false,
						AUTH_EMAIL_FROM: "Synch <noreply@example.com>",
						TEST_MIGRATIONS: migrations,
					},
				},
			};
		}),
	],
	test: {
		// With Vitest 5.1.2, Cloudflare pool workers intermittently exit before
		// reporting results when the filesystem module cache is enabled.
		fsModuleCache: false,
		include: ["test/**/*.test.ts"],
		// self-host and unit tests need real Node capabilities (native
		// better-sqlite3/ws bindings, raw net sockets, child processes) and run
		// under vitest.unit.config.mts's plain node environment instead - they
		// can't run inside the Miniflare/workerd sandbox this config uses.
		exclude: ["test/self-host/**", "test/unit/**"],
		setupFiles: ["./test/setup.ts"],
		testTimeout: 20_000,
	},
});
