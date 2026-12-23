import { plugin } from "bun";
import { resolve } from "node:path";

plugin({
  name: "adaptive-runtime",
  setup(build) {
    build.onResolve({ filter: /\/wasm\/(vault-bindings|bindings)\.js$/ }, ({ path, importer }) => {
      if (/\/packages\/(vault-crypto|sync-runtime)\//.test(importer)) {
        return {
          path: resolve(import.meta.dir, "../../../target/adaptive-e2e", path.split("/").pop()),
        };
      }
    });
  },
});
