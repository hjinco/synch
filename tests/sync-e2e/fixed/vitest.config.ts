import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const bindings = fileURLToPath(new URL("../../../target/fixed-e2e/bindings.js", import.meta.url));
export default defineConfig({
  resolve: { alias: { obsidian: fileURLToPath(new URL("../../../apps/obsidian-plugin/src/test-stubs/obsidian.ts", import.meta.url)) } },
  plugins: [{
    name: "fixed-runtime",
    enforce: "pre",
    resolveId(source, importer) {
      if (importer?.includes("/packages/vault-crypto/") && source.endsWith("/wasm/vault-bindings.js")) {
        return fileURLToPath(new URL("../../../target/fixed-e2e/vault-bindings.js", import.meta.url));
      }
      if (importer?.includes("/packages/sync-runtime/") && source.endsWith("/wasm/crypto-fixtures.js")) {
        return fileURLToPath(new URL("../../../target/fixed-e2e/crypto-fixtures.js", import.meta.url));
      }
      if (importer?.includes("/packages/sync-runtime/") && source.endsWith("/wasm/bindings.js")) return bindings;
    },
  }],
  test: { include: ["fixed/*.test.ts"], testTimeout: 90_000, hookTimeout: 90_000, fileParallelism: false },
});
