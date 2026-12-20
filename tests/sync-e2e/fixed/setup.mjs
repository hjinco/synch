import { plugin } from "bun";
import { resolve } from "node:path";

plugin({
  name: "fixed-runtime",
  setup(build) {
    build.onResolve(
      { filter: /\/wasm\/(vault-bindings|crypto-fixtures|bindings)\.js$/ },
      ({ path, importer }) => {
        if (/\/packages\/(vault-crypto|sync-runtime)\//.test(importer)) {
          return {
            path: resolve(import.meta.dir, "../../../target/fixed-e2e", path.split("/").pop()),
          };
        }
      },
    );
  },
});
