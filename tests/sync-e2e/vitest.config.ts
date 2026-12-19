import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
export default defineConfig({
  resolve: { alias: { obsidian: fileURLToPath(new URL("../../apps/obsidian-plugin/src/test-stubs/obsidian.ts", import.meta.url)) } },
  test: { include: ["scenarios/**/*.test.ts"], fileParallelism: false, testTimeout: 30_000, hookTimeout: 120_000 },
});
