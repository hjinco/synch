import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, describe, test } from "bun:test";
import { testRunners } from "./ci-plan.mjs";

test("every affected suite runs once and one runner checks test types", () => {
  const suites = ["integration:wasm", "e2e:cli", "integration:obsidian", "integration:interop", "integration:transfer", "integration:cli"];
  for (const bindings of [true, false]) {
    for (let mask = 0; mask < 2 ** suites.length; mask++) {
      const selected = suites.filter((_, i) => mask & (1 << i));
      const { wasmRunners, adaptiveRunners } = testRunners(selected, bindings);
      const runners = [...wasmRunners, ...adaptiveRunners];
      assert.deepEqual(runners.flatMap(runner => runner.tests), selected);
      assert.equal(runners.filter(runner => runner.typecheck).length, selected.length ? 1 : 0);
      assert(wasmRunners.every(runner => runner.variant === "wasm"));
      assert(adaptiveRunners.every(runner => runner.variant === "adaptive"));
      assert(wasmRunners.length <= (bindings ? 2 : 1));
      assert(adaptiveRunners.length <= 3);
    }
  }
  const full = testRunners(suites, true);
  assert.equal(full.wasmRunners.length, 2);
  assert.equal(full.adaptiveRunners.length, 3);
  assert.deepEqual(full.adaptiveRunners.map(runner => runner.build), ["build:adaptive:wasm", undefined, "build:adaptive:cli"]);
  const noTypes = testRunners(suites, false, false);
  assert(![...noTypes.wasmRunners, ...noTypes.adaptiveRunners].some(runner => runner.typecheck));
});

test("CI Success checks every job, including newly added ones", () => {
  const { success, ...jobs } = Bun.YAML.parse(readFileSync(".github/workflows/ci.yml", "utf8")).jobs;
  assert.deepEqual(new Set(success.needs), new Set(Object.keys(jobs)));
});

test("generated simulations run on schedule or dispatch even when a shared scenario fails", () => {
  const { jobs } = Bun.YAML.parse(readFileSync(".github/workflows/sync-simulation.yml", "utf8"));
  const steps = jobs.simulate.steps;
  assert(steps.some(step => step.id === "dependencies"));
  assert.equal(steps.find(step => step.id === "simulation").if,
    "!cancelled() && steps.dependencies.outcome == 'success' && (github.event_name == 'schedule' || github.event_name == 'workflow_dispatch')");
});

describe("Turbo routes actual Git changes across Rust, Wasm and TypeScript", () => {
  const cwd = mkdtempSync(join(tmpdir(), "synch-ci-"));
  afterAll(() => rmSync(cwd, { recursive: true, force: true }));
  const run = (command, args) => execFileSync(command, args, { cwd, encoding: "utf8" }).trim();
  const git = (...args) => run("git", args);
  const plan = base => JSON.parse(run(process.execPath, ["--no-env-file", resolve("scripts/ci-plan.mjs"), base, "HEAD"]));

  // Use the real workspace graph in a private repository. No install, network,
  // user index or existing branch history is needed to simulate a push.
  const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--",
    "package.json", "*/package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml",
    "Cargo.toml", "Cargo.lock", "rust-toolchain.toml", "*/Cargo.toml", "*.rs",
  ], { encoding: "utf8" }).split("\0").filter(file => file && existsSync(file));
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
  const rust = ["rust"];
  const hosts = ["wasm", "adaptive"];
  const shared = [...hosts, "docker", "bindings"];
  const all = [...api, ...rust, ...hosts, "bindings", "cli", "lint", "plugin", "simulation", "vault", "automation"];
  const suites = result => new Set(Object.keys(result).filter(key => result[key] === true));
  const allTests = ["integration:wasm", "e2e:cli", "integration:obsidian", "integration:interop", "integration:transfer", "integration:cli"];

  const pluginTests = ["integration:obsidian", "integration:interop"];
  const scenarioTests = ["integration:wasm", ...pluginTests, "integration:cli"];
  const cloudflareHosts = ["integration:wasm", "e2e:cli", "integration:cli"];
  const deviceTests = allTests.slice(0, -1);
  const nativeTests = ["e2e:cli", "integration:interop", "integration:transfer", "integration:cli"];
  const community = ["api", "build", ...hosts];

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
    ["apps/api/test/integration/sharing/new.test.ts", ["api", "lint"], [], ["test:integration:cloudflare"]],
    ["apps/api/test/self-host/new.test.ts", ["api", "lint"], [], ["test:e2e:bun"]],
    ["apps/api/test/helpers/shared.ts", ["api", "lint"], [], serverTests],
    ["apps/obsidian-plugin/src/main.ts", ["lint", "plugin"]],
    ["apps/obsidian-plugin/src/app/sync-application.ts", ["adaptive", "lint", "plugin"], ["integration:obsidian", "integration:interop"]],
    ["apps/obsidian-plugin/src/app/sync-controller.test.ts", ["lint", "plugin"]],
    ["apps/obsidian-plugin/src/adapters/http.test.ts", ["lint", "plugin"]],
    ["apps/obsidian-plugin/src/adapters/replacements/files.test.ts", ["lint", "plugin"]],
    ["apps/obsidian-plugin/src/adapters/replacements/files.ts", [...hosts, "bindings", "lint", "plugin"], ["integration:wasm", ...pluginTests, "integration:transfer"]],
    ["apps/obsidian-plugin/src/test-support/deployment-store.ts", [...shared, "lint", "plugin"], deviceTests],
    ["tests/harness/device.ts", [...shared, "lint"], deviceTests],
    ["tests/harness/controls.ts", [...shared, "lint"], deviceTests],
    ["tests/integration/shared/new.ts", [...hosts, "lint"]],
    ["tests/harness/new/helper.ts", [...hosts, "lint"]],
    ["tests/integration/clients/wasm/sync.test.ts", ["wasm", "lint"], ["integration:wasm"]],
    ["tests/e2e/cli/native-cli.test.ts", ["wasm", "lint"], ["e2e:cli"]],
    ["tests/e2e/obsidian/desktop.e2e.ts", ["lint", "plugin"], []],
    ["tests/integration/clients/cli/shared.test.ts", ["adaptive", "lint"], ["integration:cli"]],
    ["tests/integration/interop/cli-plugin.test.ts", ["adaptive", "lint"], ["integration:interop"]],
    ["tests/integration/transfer/batches.test.ts", ["adaptive", "lint"], ["integration:transfer"]],
    ["tests/integration/clients/obsidian/platform.test.ts", ["adaptive", "lint"], ["integration:obsidian"]],
    ["tests/harness/clients/new-helper.ts", ["lint", "plugin"], []],
    ["tests/harness/clients/plugin-peer.ts", ["adaptive", "lint"], pluginTests],
    ["tests/harness/clients/cli.ts", ["adaptive", "lint"], nativeTests.slice(1)],
    ["tests/harness/clients/native-device.ts", ["adaptive", "lint"], ["integration:interop", "integration:cli"]],
    ["tests/harness/world.ts", [...hosts, "lint"], ["integration:wasm", "integration:obsidian"]],
    ["tests/harness/clients/build-cli.mjs", ["adaptive", "lint"], nativeTests.slice(1)],
    ["tests/integration/upgrade/images.json", ["docker"]],
    ["tests/integration/upgrade/new.test.ts", ["docker", "lint"]],
    ["tests/package.json", [...shared, "lint"]],
    ["packages/cloudflare-test/src/runner.ts", ["api", "lint", "plugin"], [], ["test:integration:cloudflare"]],
    ["packages/sync-testkit/src/server/cloudflare.ts", [...shared, "lint", "plugin"]],
    ["packages/sync-testkit/src/account.ts", [...shared, "lint", "plugin"]],
    ["packages/sync-runtime/src/host/new.ts", [...shared, "lint", "plugin"], deviceTests],
    ["apps/api/metadata.json", [...api, ...hosts, "bindings"], allTests, serverTests],
    ["packages/sync-client/src/remote.ts", ["api", "adaptive", "lint", "plugin"], pluginTests, ["test:e2e:bun"]],
    ["packages/sync-client/src/remote-vault/manager.ts", ["api", "adaptive", "lint", "plugin"], pluginTests, ["test:e2e:bun"]],
    ["packages/sync-client/src/billing.ts", ["lint", "plugin"]],
    ["packages/vault-crypto/fixtures/legacy-envelopes.json", ["plugin", "rust"]],
    ["packages/sync-runtime/tests/fixtures/README.md", []],
    ["apps/obsidian-plugin/src/app/subscription-service.ts", ["lint", "plugin"]],
    ["apps/obsidian-plugin/styles.css", ["plugin"]],
    ["apps/api/web/stories/mocks.ts", ["api", "lint"], [], []],
    ["apps/api/.storybook/main.ts", ["api", "lint"], [], []],
    ["packages/sync-client/src/auth/manager.ts", ["adaptive", "lint", "plugin"], pluginTests],
    ["packages/sync-client/src/remote-vault/manager.create.test.ts", ["lint", "plugin"]],
    ["packages/sync-testkit/src/account.test.ts", ["lint", "plugin"]],
    ["tests/architecture/sync.test.ts", ["lint", "plugin"]],
    ["packages/sync-runtime/tests/wasm/admission.test.ts", ["lint", "plugin"]],
    ["apps/obsidian-plugin/src/ui/sharing/sharing-modal.ts", ["lint", "plugin"]],
    ["apps/api/pnpm-lock.yaml", ["api", "build"], [], []],
    ["eslint.config.mjs", ["lint", "plugin"]],
    ["apps/api/Dockerfile", ["docker"]],
    [".dockerignore", ["docker"]],
    ["apps/api/scripts/build-docker.mjs", ["docker", "api", "lint"], [], []],
    ["apps/api/scripts/build-bun.mjs", [...api, "lint"], [], []],
    ["apps/api/src/deploy/targets/bun-community/main.ts", [...api, ...hosts, "bindings", "lint"], allTests, ["test:unit", "test:e2e:bun"]],
    ["apps/api/test/simulation/server.ts", ["api", "simulation", "lint"]],
    ["apps/api/test/helpers/coordinator/sqlite.ts", ["api", "simulation", "lint"], [], serverTests],
    ["apps/api/test/fixtures/replication.json", ["api", ...shared, "plugin", ...rust], deviceTests, ["test:unit"]],
    ["apps/api/src/server/engine/index.ts", [...api, ...hosts, "bindings", "lint", "simulation"], allTests, serverTests],
    ["apps/api/wrangler.jsonc", community, cloudflareHosts, ["test:unit"]],
    ["apps/api/src/deploy/targets/cloudflare-community/worker.ts", [...community, "lint"], cloudflareHosts, ["test:unit", "test:integration:cloudflare"]],
    ["apps/api/src/deploy/targets/cloudflare-managed/queue.ts", ["api", "build", "lint"], [], ["test:unit", "test:integration:cloudflare"]],
    ["apps/api/scripts/self-host-update.mjs", ["api", "lint"], [], ["test:unit"]],
    ["apps/api/scripts/build-public.mjs", [...api, ...hosts, "bindings", "lint"], cloudflareHosts, serverTests],
    ["apps/api/drizzle/0001.sql", [...api, ...hosts, "bindings"], allTests, serverTests],
    ["apps/api/drizzle-do/0001.sql", [...api, ...hosts, "bindings", "simulation"], allTests, serverTests],
    ["crates/sync-core/tests/architecture.rs", rust],
    ["apps/cli/tests/status.rs", rust],
    ["apps/cli/src/main.rs", ["cli", ...hosts, ...rust], nativeTests],
    ["crates/sync-runtime-wasm/src/lib.rs", [...shared, ...rust, "plugin"], deviceTests],
    ["crates/sync-native/src/lib.rs", ["cli", ...hosts, ...rust], nativeTests],
    ["crates/sync-runtime/src/lib.rs", ["cli", ...shared, ...rust, "plugin", "simulation"]],
    ["crates/sync-scheduler/src/lib.rs", ["cli", ...shared, ...rust, "plugin", "simulation"]],
    ["simulation/host/src/clock.rs", [...rust, "simulation"]],
    ["tests/simulation/harness/src/lib.rs", [...rust, "simulation"]],
    ["simulation/scenarios/catalog.json", [...rust, "simulation", "plugin"]],
    ["simulation/environments/mobile.json", ["plugin"]],
    ["simulation/config/environment.ts", ["plugin", "lint"]],
    ["tests/simulation/explore.ts", ["plugin", "lint"]],
    ["benchmarks/sync/src/runners/runner.ts", ["plugin", "lint"]],
    ["tests/simulation/regressions/cases/moves.rs", [...rust, "simulation"]],
    ["tests/contracts/rust/src/actions.rs", ["wasm", ...rust, "simulation"], ["integration:wasm"]],
    ["tests/contracts/typescript/generate-actions.ts", ["wasm", "lint"], ["integration:wasm"]],
    ["tests/contracts/schema/scenario-contract.json", [...hosts, ...rust, "simulation"], scenarioTests],
    ["tests/contracts/scenarios/moves.json", [...hosts, ...rust, "simulation", "automation"], scenarioTests],
    [".github/workflows/sync-tests.yml", ["automation", ...hosts]],
    [".github/workflows/new.yml", ["automation"]],
    [".github/scripts/new.sh", ["automation"]],
    ["tools/new.sh", ["automation"]],
    [".github/workflows/release-obsidian-plugin.yml", ["automation"]],
    [".github/scripts/prepare-obsidian-release.sh", ["automation"]],
    ["scripts/obsidian-release/build.mjs", ["lint", "automation"]],
    ["scripts/new/tool.test.mjs", ["lint", "automation"]],
    ["scripts/ci-plan.test.mjs", ["lint", "automation"]],
    ["scripts/ci-sync-coverage.mjs", [...hosts, "lint", "automation", "simulation"], scenarioTests],
    ["crates/vault-crypto/src/lib.rs", [...api, "cli", ...hosts, "bindings", "plugin", ...rust, "vault"]],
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
      assert.deepEqual(result.apiTests, suitesForApi ?? (expected.includes("build") ? apiTests : []));
      if (file === "tests/integration/upgrade/images.json") {
        git("update-ref", "refs/remotes/origin/main", "HEAD^");
        const output = run(process.execPath, ["--no-env-file", resolve("scripts/ci-affected.mjs"), "test"]);
        assert.doesNotMatch(output, /pnpm test:integration:cli/);
        assert.match(output, /SYNC_UPGRADE_MATRIX=1 pnpm test:integration:upgrade/);
      }
      if (file === "apps/obsidian-plugin/styles.css") {
        assert(result.clientChecks.bundle && !result.clientChecks.lint);
        assert.equal(result.clientChecks.wasm, "build:wasm:production");
        assert.deepEqual(result.clientChecks.packages, []);
      }
      if (file === "apps/api/web/stories/mocks.ts" || file === "apps/api/.storybook/main.ts") {
        assert(result.apiChecks.storybook && result.apiChecks.verify);
        assert(!result.apiChecks.typecheck && !result.apiChecks.lockfile && !result.build);
      }
      if (file === "apps/api/pnpm-lock.yaml") {
        assert(result.apiChecks.lockfile && result.apiChecks.template);
        assert(!result.apiChecks.verify && !result.apiChecks.bun && !result.apiChecks.managed);
      }
      if (file === "eslint.config.mjs") {
        assert(result.clientChecks.lint && !result.clientChecks.bundle && !result.clientChecks.wasm);
        assert(!result.clientChecks.all && !result.clientChecks.packages.length);
      }
      if (file === "apps/api/metadata.json") assert.deepEqual(result.packages, []);
      if (file === "apps/api/wrangler.jsonc") {
        assert(result.apiChecks.community && result.apiChecks.template);
        assert(!result.apiChecks.bun && !result.apiChecks.managed);
      }
      if (file === "apps/api/src/deploy/targets/cloudflare-managed/queue.ts") {
        assert(result.apiChecks.managed);
        assert(!result.apiChecks.bun && !result.apiChecks.community && !result.apiChecks.template);
      }
      if (file === "apps/api/src/deploy/targets/bun-community/main.ts") {
        assert(result.apiChecks.bun);
        assert(!result.apiChecks.managed && !result.apiChecks.community);
      }
      if (file === "benchmarks/sync/src/runners/runner.ts") {
        assert.deepEqual(result.clientChecks.packages, ["@synch/sync-benchmarks"]);
        assert(!result.clientChecks.lint && !result.clientChecks.bundle);
      }
      if (file === "tests/architecture/sync.test.ts") {
        assert.equal(result.clientChecks.wasm, "build:wasm:runtime");
        assert(!result.clientChecks.bundle);
      }
      if (file === "packages/sync-client/src/remote-vault/manager.create.test.ts" || file === "packages/sync-testkit/src/account.test.ts") {
        assert.equal(result.clientChecks.wasm, "build:wasm:vault");
      }
      if (file === "tests/integration/upgrade/new.test.ts") assert(result.clientChecks.dockerTypes);
      if (file === "tests/harness/device.ts") assert(!result.clientChecks.dockerTypes);
      if (file.endsWith(".test.ts")) assert(!result.clientChecks.bundle);
      if (file === "apps/obsidian-plugin/src/test-support/deployment-store.ts") {
        assert.deepEqual(result.packages, ["@synch/obsidian-plugin", "@synch/sync-tests"]);
      }
      if (file === "packages/sync-client/src/remote.ts") {
        assert(result.clientChecks.lint && result.clientChecks.bundle);
        assert(!result.clientChecks.packages.includes("@synch/sync-tests"));
        assert(result.packages.includes("@synch/obsidian-plugin"));
        assert(result.packages.includes("@synch/sync-client"));
        assert(!result.packages.includes("@synch/sync-runtime"));
      }
    });
  }

  test("moving and deleting a test checks each affected suite", () => {
    const before = "tests/integration/clients/wasm/moving.test.ts";
    const after = "tests/integration/clients/cli/moving.test.ts";
    for (const dir of [dirname(before), dirname(after)]) mkdirSync(join(cwd, dir), { recursive: true });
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
