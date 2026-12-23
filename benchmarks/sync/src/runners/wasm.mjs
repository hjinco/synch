import { existsSync } from "node:fs";
import { registerHooks } from "node:module";

// Measure one Wasm instance per worker, including the helpers used by the host.
// The comparison runner also targets older checkouts with a single module.
const runtime = new URL("../../../../packages/sync-runtime/", import.meta.url);
const production = new URL("src/wasm/bindings.js", runtime);
const testing = new URL("tests/wasm/bindings.js", runtime);
if (existsSync(testing)) {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const result = nextResolve(specifier, context);
      return result.url === production.href ? { ...result, url: testing.href } : result;
    },
  });
}
