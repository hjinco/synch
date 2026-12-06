import tseslint from "typescript-eslint";
import { defineConfig, globalIgnores } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
const sharedSources = [
  "packages/sync-client/src/**/*.ts",
  "packages/sync-runtime/src/**/*.ts",
  "packages/sync-transport/src/**/*.ts",
  "packages/sync-engine/src/**/*.ts",
  "packages/vault-crypto/src/**/*.ts",
];

export default defineConfig([
  {
    name: "synch/obsidian-plugin-and-shared-runtime",
    basePath: repositoryRoot,
    files: ["apps/obsidian-plugin/src/**/*.ts", ...sharedSources],
    extends: [obsidianmd.configs.recommended],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { project: true, tsconfigRootDir: repositoryRoot },
    },
  },
  globalIgnores([
    "**/*.js", "**/*.mjs", "**/*.mts", "**/*.json", "**/*.test.ts",
    "**/test-stubs/**", "**/test-support/**", "**/__tests__/**", "**/test/**",
  ]),
]);
