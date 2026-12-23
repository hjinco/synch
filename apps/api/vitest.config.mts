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
          configPath: "./test/wrangler.jsonc",
        },
        miniflare: {
          serviceBindings: {
            TEST_VAULT_CLIENT: async (request) =>
              Response.json(await runVaultClient((await request.json()) as VaultClientRequest)),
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
    // Bundle shared dependencies once for the isolated workerd instances.
    // Leave Node built-ins to workerd's nodejs_compat implementation.
    deps: {
      optimizer: {
        ssr: {
          enabled: true,
          exclude: ["node:crypto", "node:async_hooks"],
          include: [
            "@polar-sh/sdk/2026-10",
            "@polar-sh/better-auth",
            "better-auth",
            "better-auth/api",
            "better-auth/plugins",
            "better-auth/adapters/drizzle",
            "drizzle-orm",
            "drizzle-orm/d1",
            "drizzle-orm/durable-sqlite",
            "drizzle-orm/sqlite-core",
            "jose",
            "zod",
            "zod/mini",
            "hono",
            "hono/cors",
            "hono/factory",
            "hono/http-exception",
            "hono/utils/accept",
            "@hono/zod-validator",
          ],
        },
      },
    },
    include: ["test/**/*.test.ts"],
    // Self-host and unit suites use bun:sqlite and real TCP listeners.
    // Only integration tests run in the workerd sandbox.
    exclude: ["test/self-host/**", "test/unit/**"],
    setupFiles: ["./test/setup.ts"],
    testTimeout: 20_000,
  },
});
