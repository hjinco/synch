import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { include: ["docker/upgrade.test.ts"], testTimeout: 120_000 },
});
