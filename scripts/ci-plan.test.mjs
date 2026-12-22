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

  const all = ["api", "cli", "e2e", "lint", "plugin", "rust", "simulation", "vault"];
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
    ["apps/obsidian-plugin/src/test-support/deployment-store.ts", ["dockerOnly", "e2e", "lint", "plugin"]],
    ["tests/sync-e2e/harness/device.ts", ["dockerOnly", "e2e", "lint"]],
    ["tests/sync-e2e/harness/controls.ts", ["dockerOnly", "e2e", "lint"]],
    ["tests/sync-e2e/docker/images.json", ["dockerOnly", "e2e"]],
    ["tests/sync-e2e/package.json", ["dockerOnly", "e2e", "lint"]],
    ["packages/sync-testkit/src/account.ts", ["dockerOnly", "e2e", "lint", "plugin"]],
    ["apps/api/metadata.json", ["api", "e2e"]],
    ["packages/sync-client/src/remote.ts", ["api", "e2e", "lint", "plugin"]],
    ["apps/api/test/fixtures/replication.json", ["api", "e2e", "plugin", "rust"]],
    ["apps/api/src/server/engine/index.ts", ["api", "e2e", "lint", "simulation"]],
    ["apps/api/wrangler.jsonc", ["api", "e2e"]],
    ["apps/api/src/deploy/targets/cloudflare-community/worker.ts", ["api", "e2e", "lint"]],
    ["apps/api/drizzle/0001.sql", ["api", "e2e"]],
    ["apps/api/drizzle-do/0001.sql", ["api", "e2e", "simulation"]],
    ["crates/sync-native/src/lib.rs", ["cli", "e2e", "rust", "simulation"]],
    ["simulation/runner/scenarios.json", ["e2e", "rust", "simulation"]],
    ["crates/vault-crypto/src/lib.rs", ["api", "cli", "e2e", "plugin", "rust", "vault"]],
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
      assert.deepEqual(suites(result), expected);
      if (file === "tests/sync-e2e/docker/images.json") {
        git("update-ref", "refs/remotes/origin/main", "HEAD^");
        const output = run(process.execPath, ["--no-env-file", resolve("scripts/ci-affected.mjs"), "test"]);
        assert.match(output, /SYNC_UPGRADE_MATRIX=1 pnpm -C tests\/sync-e2e test:docker-upgrade/);
      }
      if (file === "apps/api/metadata.json") assert.deepEqual(result.packages, ["@synch/sync-e2e"]);
      if (file === "apps/obsidian-plugin/src/test-support/deployment-store.ts") {
        assert.deepEqual(result.packages, ["@synch/obsidian-plugin", "@synch/sync-e2e"]);
      }
      if (file === "packages/sync-client/src/remote.ts") {
        assert(result.packages.includes("@synch/obsidian-plugin"));
        assert(result.packages.includes("@synch/sync-client"));
        assert(!result.packages.includes("@synch/sync-runtime"));
      }
    });
  }
});
