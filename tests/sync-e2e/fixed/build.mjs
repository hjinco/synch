import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("../../../", import.meta.url));
execFileSync("pnpm", ["exec", "node", "scripts/build-sync-wasm.mjs", "--fixed-e2e"], {
  cwd,
  stdio: "inherit",
});
execFileSync(
  "cargo",
  ["build", "--locked", "-p", "synch-cli", "--release", "--target-dir", "target/fixed-e2e"],
  {
    cwd,
    stdio: "inherit",
    env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: "--cfg=synch_fixed_e2e" },
  },
);
