import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, describe, test } from "bun:test";

test("CI Success checks every job, including newly added ones", () => {
  const { success, ...jobs } = Bun.YAML.parse(
    readFileSync(".github/workflows/ci.yml", "utf8"),
  ).jobs;
  assert.deepEqual(new Set(success.needs), new Set(Object.keys(jobs)));
});

test("a failed shared scenario or regression does not suppress generated simulations", () => {
  const { jobs } = Bun.YAML.parse(readFileSync(".github/workflows/sync-simulation.yml", "utf8"));
  const steps = jobs.simulate.steps;
  assert(steps.some((step) => step.id === "dependencies"));
  assert.equal(
    steps.find((step) => step.id === "simulation").if,
    "!cancelled() && steps.dependencies.outcome == 'success'",
  );
});

describe("Turbo routes actual Git changes across Rust, Wasm and TypeScript", () => {
  const cwd = mkdtempSync(join(tmpdir(), "synch-ci-"));
  afterAll(() => rmSync(cwd, { recursive: true, force: true }));
  const run = (command, args) => execFileSync(command, args, { cwd, encoding: "utf8" }).trim();
  const git = (...args) => run("git", args);
  const plan = (base) =>
    JSON.parse(
      run(process.execPath, ["--no-env-file", resolve("scripts/ci-plan.mjs"), base, "HEAD"]),
    );

  // Use the real workspace graph in a private repository. No install, network,
  // user index or existing branch history is needed to simulate a push.
  const files = execFileSync(
    "git",
    [
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
      "--",
      "package.json",
      "*/package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      "Cargo.toml",
      "Cargo.lock",
      "rust-toolchain.toml",
      "*/Cargo.toml",
      "*.rs",
    ],
    { encoding: "utf8" },
  )
    .split("\0")
    .filter((file) => file && existsSync(file));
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

  const api = ["api", "build", "docker"];
  const apiTests = ["test:web", "test:unit", "test:e2e:bun", "test:integration:cloudflare"];
  const serverTests = apiTests.slice(1);
  const rust = ["rust", "automation"];
  const hosts = ["wasm", "adaptive"];
  const shared = [...hosts, "docker", "bindings"];
  const all = [
    ...api,
    ...rust,
    ...hosts,
    "bindings",
    "cli",
    "lint",
    "plugin",
    "simulation",
    "vault",
  ];
  const suites = (result) => new Set(Object.keys(result).filter((key) => result[key] === true));
  const allTests = [
    "integration:wasm",
    "e2e:cli",
    "integration:obsidian",
    "integration:interop",
    "integration:transfer",
    "integration:cli",
  ];

  test("missing and unchanged bases", () => {
    const fallback = plan("0".repeat(40));
    assert.deepEqual(suites(fallback), new Set(all));
    assert.deepEqual(fallback.tests, allTests);
    assert.deepEqual(suites(plan("HEAD")), new Set());
  });

  for (const [file, expected, tests, suitesForApi] of [
    ["README.md", []],
    ["benchmarks/sync/README.md", []],
    ["apps/obsidian-plugin/release-notes/next.md", []],
    ["apps/api/web/src/pages/home.tsx", [...api, "lint"]],
    ["apps/api/web/vendor/vault-crypto.js", [...api, "lint", "vault"]],
    ["apps/api/web/src/new.test.tsx", ["api", "lint"], [], ["test:web"]],
    ["apps/api/test/unit/new.test.ts", ["api", "lint"], [], ["test:unit"]],
    ["apps/api/src/server/new.test.ts", ["api", "lint"], [], ["test:unit"]],
    ["apps/api/test/integration/new.test.ts", ["api", "lint"], [], ["test:integration:cloudflare"]],
    ["apps/api/test/self-host/new.test.ts", ["api", "lint"], [], ["test:e2e:bun"]],
    ["apps/api/test/helpers/shared.ts", ["api", "simulation", "lint"], [], serverTests],
    ["apps/obsidian-plugin/src/main.ts", ["lint", "plugin"]],
    [
      "apps/obsidian-plugin/src/app/sync-application.ts",
      ["adaptive", "lint", "plugin"],
      ["integration:obsidian", "integration:interop"],
    ],
    ["apps/obsidian-plugin/src/app/sync-controller.test.ts", ["lint", "plugin"]],
    ["apps/obsidian-plugin/src/adapters/http.test.ts", ["lint", "plugin"]],
    ["apps/obsidian-plugin/src/adapters/replacements/files.test.ts", ["lint", "plugin"]],
    ["apps/obsidian-plugin/src/adapters/replacements/files.ts", [...shared, "lint", "plugin"]],
    ["apps/obsidian-plugin/src/test-support/deployment-store.ts", [...shared, "lint", "plugin"]],
    ["tests/harness/device.ts", [...shared, "lint"]],
    ["tests/harness/controls.ts", [...shared, "lint"]],
    ["tests/integration/shared/new.ts", [...shared, "lint"]],
    ["tests/harness/new/helper.ts", [...shared, "lint"]],
    ["tests/integration/clients/wasm/sync.test.ts", ["wasm", "lint"], ["integration:wasm"]],
    ["tests/e2e/cli/native-cli.test.ts", ["wasm", "lint"], ["e2e:cli"]],
    ["tests/e2e/obsidian/desktop.e2e.ts", ["lint"], []],
    ["tests/integration/clients/cli/shared.test.ts", ["adaptive", "lint"], ["integration:cli"]],
    ["tests/integration/interop/cli-plugin.test.ts", ["adaptive", "lint"], ["integration:interop"]],
    ["tests/integration/transfer/batches.test.ts", ["adaptive", "lint"], ["integration:transfer"]],
    [
      "tests/integration/clients/obsidian/platform.test.ts",
      ["adaptive", "lint"],
      ["integration:obsidian"],
    ],
    [
      "tests/harness/clients/new-helper.ts",
      ["adaptive", "lint"],
      ["integration:obsidian", "integration:interop", "integration:transfer", "integration:cli"],
    ],
    ["tests/integration/upgrade/images.json", ["docker"]],
    ["tests/integration/upgrade/new.test.ts", ["docker", "lint"]],
    ["tests/package.json", [...shared, "lint"]],
    ["packages/sync-testkit/src/account.ts", [...shared, "lint", "plugin"]],
    ["packages/sync-runtime/src/host/new.ts", [...shared, "lint", "plugin"]],
    ["apps/api/metadata.json", [...api, ...hosts, "bindings"]],
    [
      "packages/sync-client/src/remote.ts",
      ["api", ...shared, "lint", "plugin"],
      allTests,
      ["test:e2e:bun"],
    ],
    [
      "apps/api/test/fixtures/replication.json",
      ["api", ...shared, "plugin", ...rust],
      allTests,
      serverTests,
    ],
    ["apps/api/src/server/engine/index.ts", [...api, ...hosts, "bindings", "lint", "simulation"]],
    ["apps/api/wrangler.jsonc", [...api, ...hosts, "bindings"]],
    [
      "apps/api/src/deploy/targets/cloudflare-community/worker.ts",
      [...api, ...hosts, "bindings", "lint"],
    ],
    ["apps/api/src/deploy/targets/cloudflare-managed/queue.ts", [...api, "lint"]],
    ["apps/api/scripts/self-host-update.mjs", [...api, "lint"]],
    ["apps/api/scripts/build-public.mjs", [...api, ...hosts, "bindings", "lint"]],
    ["apps/api/drizzle/0001.sql", [...api, ...hosts, "bindings"]],
    ["apps/api/drizzle-do/0001.sql", [...api, ...hosts, "bindings", "simulation"]],
    ["crates/sync-native/src/lib.rs", ["cli", ...hosts, ...rust, "simulation"], allTests.slice(1)],
    ["crates/sync-runtime/src/lib.rs", ["cli", ...shared, ...rust, "plugin", "simulation"]],
    ["simulation/host/src/clock.rs", [...rust, "simulation"]],
    ["tests/simulation/harness/src/lib.rs", [...rust, "simulation"]],
    ["simulation/scenarios/catalog.json", [...rust, "simulation", "plugin"]],
    ["simulation/environments/mobile.json", ["simulation", "plugin"]],
    ["simulation/config/environment.ts", ["simulation", "plugin", "lint"]],
    ["tests/simulation/explore.ts", ["simulation", "plugin", "lint"]],
    ["benchmarks/sync/src/runners/runner.ts", ["plugin", "lint"]],
    ["tests/simulation/regressions/cases/moves.rs", [...rust, "simulation"]],
    ["tests/contracts/rust/src/actions.rs", [...hosts, ...rust, "simulation"]],
    ["tests/contracts/schema/scenario-contract.json", [...hosts, ...rust, "simulation"]],
    ["tests/contracts/scenarios/moves.json", [...hosts, ...rust, "simulation"]],
    [".github/workflows/sync-tests.yml", ["automation", ...hosts]],
    [".github/workflows/new.yml", ["automation"]],
    [".github/scripts/new.sh", ["automation"]],
    ["tools/new.sh", ["automation"]],
    [".github/workflows/release-obsidian-plugin.yml", ["automation"]],
    [".github/scripts/prepare-obsidian-release.sh", ["automation"]],
    ["scripts/obsidian-release/build.mjs", ["lint", "automation"]],
    ["scripts/new/tool.test.mjs", ["lint", "automation"]],
    ["scripts/ci-plan.test.mjs", ["lint", "automation"]],
    ["scripts/ci-sync-coverage.mjs", all],
    [
      "crates/vault-crypto/src/lib.rs",
      [...api, "cli", ...hosts, "bindings", "plugin", ...rust, "vault"],
    ],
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
      assert.deepEqual(suites(result), new Set(expected));
      assert.deepEqual(result.tests, tests ?? (expected.includes("wasm") ? allTests : []));
      assert.deepEqual(
        result.apiTests,
        suitesForApi ?? (expected.includes("build") ? apiTests : []),
      );
      if (file === "tests/integration/upgrade/images.json") {
        git("update-ref", "refs/remotes/origin/main", "HEAD^");
        const output = run(process.execPath, [
          "--no-env-file",
          resolve("scripts/ci-affected.mjs"),
          "test",
        ]);
        assert.doesNotMatch(output, /pnpm test:integration:cli/);
        assert.match(output, /SYNC_UPGRADE_MATRIX=1 pnpm test:integration:upgrade/);
      }
      if (file === "apps/api/metadata.json")
        assert.deepEqual(result.packages, ["@synch/sync-tests"]);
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

  test("moving and deleting a test checks each affected suite", () => {
    const before = "tests/integration/clients/wasm/moving.test.ts";
    const after = "tests/integration/clients/cli/moving.test.ts";
    for (const dir of [dirname(before), dirname(after)])
      mkdirSync(join(cwd, dir), { recursive: true });
    appendFileSync(join(cwd, before), "test('move', () => {});\n");
    commit();
    git("mv", before, after);
    commit();
    assert.deepEqual(plan("HEAD^").tests, ["integration:wasm", "integration:cli"]);
    git("rm", "-q", after);
    commit();
    assert.deepEqual(plan("HEAD^").tests, ["integration:cli"]);
  });
});
