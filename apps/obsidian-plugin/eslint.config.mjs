import tseslint from "typescript-eslint";
import { defineConfig, globalIgnores } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
const sharedSources = [
  "packages/sync-client/src/**/*.ts",
  "packages/sync-runtime/src/**/*.ts",
  "packages/sync-transport/src/**/*.ts",
  "packages/vault-crypto/src/**/*.ts",
];

export default defineConfig([
  {
    name: "synch/obsidian-plugin-and-shared-runtime",
    basePath: repositoryRoot,
    files: ["apps/obsidian-plugin/src/**/*.ts", ...sharedSources],
    // Obsidian review also scans test-support helpers shipped in the source archive.
    extends: obsidianmd.configs.recommended.map((config) => ({
      ...config,
      ignores: config.ignores ? [...config.ignores, "!**/test-support/**"] : [],
    })),
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { project: true, tsconfigRootDir: repositoryRoot },
    },
  },
  {
    name: "synch/obsidian-release-metadata",
    basePath: repositoryRoot,
    files: ["manifest.json", "package.json", "LICENSE"],
    extends: [obsidianmd.configs.recommended],
  },
  globalIgnores([
    "**/*.js",
    "**/*.mjs",
    "**/*.mts",
    "**/*.test.ts",
    "**/test-stubs/**",
    "**/__tests__/**",
    "**/test/**",
  ]),
]);
