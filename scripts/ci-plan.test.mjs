import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, describe, test } from "bun:test";

describe("Turbo routes actual Git changes across Rust, Wasm and TypeScript", () => {
  const cwd = mkdtempSync(join(tmpdir(), "synch-ci-"));
  afterAll(() => rmSync(cwd, { recursive: true, force: true }));
  const run = (command, args) => execFileSync(command, args, { cwd, encoding: "utf8" }).trim();
  const git = (...args) => run("git", args);
  const plan = base => JSON.parse(run(process.execPath, ["--no-env-file", resolve("scripts/ci-plan.mjs"), base, "HEAD"]));

  // Use the real workspace graph in a private repository. No install, network,
  // user index or existing branch history is needed to simulate a push.
  const files = execFileSync("git", ["ls-files", "-z", "--",
    "package.json", "*/package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml",
    "Cargo.toml", "Cargo.lock", "rust-toolchain.toml", "*/Cargo.toml", "*.rs",
  ], { encoding: "utf8" }).split("\0").filter(Boolean);
  for (const file of [...files, "turbo.json"]) {
    mkdirSync(join(cwd, dirname(file)), { recursive: true });
    copyFileSync(file, join(cwd, file));
  }
  git("init", "-q", "-b", "main");
  git("config", "user.name", "CI test");
  git("config", "user.email", "ci@example.org");
  git("config", "commit.gpgsign", "false");
  function commit() {
    git("add", ".");
    git("commit", "-qm", "test: simulate push");
  }
  commit();

  const all = ["api", "cli", "lint", "plugin", "rust", "simulation", "sync", "vault"];
  const suites = result => Object.keys(result).filter(key => result[key] === true).sort();
  test("missing and unchanged bases", () => {
    assert.deepEqual(suites(plan("0".repeat(40))), all);
    assert.deepEqual(suites(plan("HEAD")), []);
  });

  for (const [file, expected] of [
    ["README.md", []],
    ["apps/api/web/src/pages/home.tsx", ["api", "lint"]],
    ["apps/api/web/vendor/vault-crypto.js", ["api", "lint", "vault"]],
    ["apps/obsidian-plugin/src/main.ts", ["lint", "plugin"]],
    ["apps/obsidian-plugin/src/test-support/deployment-store.ts", ["dockerOnly", "sync", "lint", "plugin"]],
    ["tests/harness/device.ts", ["dockerOnly", "sync", "lint"]],
    ["tests/harness/controls.ts", ["dockerOnly", "sync", "lint"]],
    ["tests/integration/sync/sync.test.ts", ["sync", "lint"]],
    ["tests/e2e/cli/native-cli.test.ts", ["sync", "lint"]],
    ["tests/integration/native/shared.test.ts", ["sync", "lint"]],
    ["tests/integration/adaptive/platform.test.ts", ["sync", "lint"]],
    ["tests/integration/upgrade/images.json", ["dockerOnly", "sync"]],
    ["tests/package.json", ["dockerOnly", "sync", "lint"]],
    ["packages/sync-testkit/src/account.ts", ["dockerOnly", "sync", "lint", "plugin"]],
    ["apps/api/metadata.json", ["api", "sync"]],
    ["packages/sync-client/src/remote.ts", ["api", "sync", "lint", "plugin"]],
    ["apps/api/test/fixtures/replication.json", ["api", "sync", "plugin", "rust"]],
    ["apps/api/src/server/engine/index.ts", ["api", "sync", "lint", "simulation"]],
    ["apps/api/wrangler.jsonc", ["api", "sync"]],
    ["apps/api/src/deploy/targets/cloudflare-community/worker.ts", ["api", "sync", "lint"]],
    ["apps/api/drizzle/0001.sql", ["api", "sync"]],
    ["apps/api/drizzle-do/0001.sql", ["api", "sync", "simulation"]],
    ["crates/sync-native/src/lib.rs", ["cli", "sync", "rust", "simulation"]],
    ["simulation/runner/scenarios.json", ["sync", "rust", "simulation"]],
    [".github/workflows/sync-tests.yml", ["sync"]],
    ["scripts/ci-sync-coverage.mjs", all],
    ["crates/vault-crypto/src/lib.rs", ["api", "cli", "sync", "plugin", "rust", "vault"]],
    [".github/workflows/ci.yml", all],
    [".github/actions/setup-js/action.yml", all],
    [".bun-version", all],
    ["rust-toolchain.toml", all],
  ]) {
    test(file, () => {
      mkdirSync(join(cwd, dirname(file)), { recursive: true });
      appendFileSync(join(cwd, file), "\n");
      commit();
      const result = plan("HEAD^");
      assert.deepEqual(suites(result), expected.sort());
      if (file === "tests/integration/upgrade/images.json") {
        git("update-ref", "refs/remotes/origin/main", "HEAD^");
        const output = run(process.execPath, ["--no-env-file", resolve("scripts/ci-affected.mjs"), "test"]);
        assert.match(output, /pnpm test:integration:native/);
        assert.match(output, /SYNC_UPGRADE_MATRIX=1 pnpm test:integration:upgrade/);
      }
      if (file === "apps/api/metadata.json") assert.deepEqual(result.packages, ["@synch/sync-tests"]);
      if (file === "apps/obsidian-plugin/src/test-support/deployment-store.ts") {
        assert.deepEqual(result.packages, ["@synch/obsidian-plugin", "@synch/sync-tests"]);
      }
      if (file === "packages/sync-client/src/remote.ts") {
        assert(result.packages.includes("@synch/obsidian-plugin"));
        assert(result.packages.includes("@synch/sync-client"));
        assert(!result.packages.includes("@synch/sync-runtime"));
      }
    });
  }
});
