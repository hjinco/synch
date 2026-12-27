import { cloudflareTests } from "@synch/cloudflare-test";

await cloudflareTests({
  configPath: "./test/fixture/wrangler.jsonc",
  migrationsDir: "./test/fixture/migrations",
  filter: /\/fixture\/(cases|isolated)\.ts$/,
  bindings: {},
});
