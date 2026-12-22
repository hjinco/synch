import { defineConfig } from "e2e";
import desktop from "./desktop.config";

export default defineConfig({
  ...desktop,
  tests: "sync.e2e.ts",
  output: ".e2e/sync",
  timeout: 360_000,
  assertionTimeout: 15_000,
  actionTimeout: 15_000,
});
