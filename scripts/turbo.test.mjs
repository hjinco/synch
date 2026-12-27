import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join, relative, resolve, sep } from "node:path";
import { test } from "bun:test";

// Check what Turbo actually schedules and hashes. Custom Cargo commands do
// not all inherit the built-in build task's transitive inputs.
function plan(script) {
  return dryRun("run", script);
}

function dryRun(...commandArgs) {
  // Use pnpm's actual entry point, which can be a native binary or a JS
  // file behind a Windows .cmd shim.
  const pnpm = process.env.npm_execpath ?? "pnpm";
  const [command, ...args] = /\.[cm]?js$/i.test(pnpm) ? [process.env.npm_node_execpath ?? "node", pnpm] : [pnpm];
  const { tasks } = JSON.parse(execFileSync(command, [...args, "-s", ...commandArgs, "--dry=json"], { encoding: "utf8" }));
  return new Map(tasks.map(task => [task.taskId, task]));
}

const wasm = plan("build:wasm");
const e2e = plan("build:e2e");
const adaptive = plan("build:adaptive");
const release = plan("build:cli:ci");
const simulation = plan("build:simulation").get("//#archive:simulation");

test("production and fixture builds can run concurrently with independent inputs", () => {
  const production = wasm.get("sync-runtime-wasm#build");
  const fixtures = wasm.get("sync-runtime-wasm#build:fixtures");
  assert.deepEqual(fixtures.dependencies, []);
  assert(!fixtures.outputs.some(file => production.outputs.includes(file)));
  for (const task of [production, fixtures]) {
    const files = inputs(wasm, task);
    assert(files.has(resolve("scripts/build-sync-wasm.mjs")));
    assert(files.has(resolve("crates/sync-runtime/src/lib.rs")));
  }
});

test("native artifacts separate runner platforms and release profiles", () => {
  const builds = [e2e.get("synch-cli#build"), adaptive.get("synch-cli#build:adaptive"), release.get("synch-cli#build:release")];
  assert.equal(new Set(builds.map(task => task.hash)).size, builds.length);
  for (const task of [...builds, simulation]) {
    assert(task.resolvedTaskDefinition.env.includes("SYNCH_BUILD_HOST"), task.taskId);
  }
});

test("simulation caches the compiled cases independently of the live API server", () => {
  assert.deepEqual(simulation.outputs, ["target/ci-simulation.tar.zst"]);
  for (const file of [
    "tests/contracts/rust/build.rs", "tests/contracts/scenarios/index.json",
    "tests/contracts/schema/scenario-contract.json", "simulation/scenarios/catalog.json",
    "tests/simulation/explorer/src/main.rs", "crates/sync-runtime/src/lib.rs",
  ]) assert(Object.hasOwn(simulation.inputs, file), file);
  assert(!Object.keys(simulation.inputs).some(file => file.startsWith("apps/api/src/")));
});

test("shared Wasm and the separate debug CLI cover E2E once with the same cache keys", () => {
  const cli = plan("build:cli:debug");
  assert.deepEqual([...cli.keys()], ["synch-cli#build"]);
  assert(!wasm.has("synch-cli#build"));
  assert.equal(wasm.size + cli.size, e2e.size);
  for (const [id, task] of [...wasm, ...cli]) {
    assert.equal(task.hash, e2e.get(id).hash, id);
  }
});

test("CI can cache each build task independently by hash", () => {
  const hashes = new Set();
  for (const task of [...e2e.values(), ...adaptive.values()]) {
    assert.equal(task.resolvedTaskDefinition.cache, true, task.taskId);
    assert.match(task.hash, /^[a-f0-9]{16}$/);
    assert(!hashes.has(task.hash), task.taskId);
    hashes.add(task.hash);
  }
});

test("Cargo integration tests never invalidate production or adaptive binaries", () => {
  for (const graph of [e2e, adaptive, release]) {
    for (const task of graph.values()) {
      const files = inputs(graph, task);
      assert(!files.has(resolve("crates/sync-core/tests/architecture.rs")), task.taskId);
      assert(!files.has(resolve("apps/cli/tests/status.rs")), task.taskId);
      assert(!files.has(resolve("crates/vault-crypto/tests/compatibility.rs")), task.taskId);
    }
  }
});

test("the API and plugin consume only production modules", () => {
  const vault = plan("build:wasm:vault");
  assert.deepEqual([...vault.keys()], ["vault-crypto#build"]);
  const plugin = plan("build:plugin");
  const bundle = plugin.get("@synch/obsidian-plugin#build:bundle");
  assert.equal(bundle.resolvedTaskDefinition.cache, false);
  assert.deepEqual(bundle.dependencies.filter(id => id.endsWith("#build")).sort(), [
    "sync-runtime-wasm#build", "vault-crypto#build",
  ]);
  assert(!plugin.has("sync-runtime-wasm#build:fixtures"));
  for (const task of [...vault.values(), ...wasm.values(), ...plugin.values()]) {
    if (task !== bundle && !task.taskId.endsWith("#source")) {
      assert.equal(task.hash, e2e.get(task.taskId).hash, task.taskId);
    }
  }
});

test("single-client adaptive builds reuse only the required artifacts", () => {
  for (const [script, target] of [["build:adaptive:cli", "synch-cli"], ["build:adaptive:wasm", "sync-runtime-wasm"]]) {
    const subset = plan(script);
    assert.deepEqual(new Set(subset.keys()), new Set(["vault-crypto#build:adaptive", target + "#build:adaptive"]));
    for (const [id, task] of subset) assert.equal(task.hash, adaptive.get(id).hash);
  }
});

test("adaptive binaries and bindings stay out of production and ordinary tests", () => {
  assert.equal(adaptive.size, 3);
  for (const task of adaptive.values()) {
    assert(task.outputs.length);
    for (const output of task.outputs) {
      assert(join(task.directory, output).startsWith(join("target", "adaptive-e2e") + sep), output);
    }
  }
});

function inputs(plan, task) {
  const files = new Set(Object.keys(task.inputs).map(file => resolve(task.directory, file)));
  for (const id of task.dependencies) {
    for (const file of inputs(plan, plan.get(id))) files.add(file);
  }
  return files;
}

test("every local Cargo dependency contributes to the consuming task hash", () => {
  const { packages } = JSON.parse(execFileSync("cargo", ["metadata", "--locked", "--no-deps", "--format-version=1"]));
  const crates = new Map(packages.map(pkg => [dirname(pkg.manifest_path), pkg]));
  const rust = dryRun("exec", "turbo", "run", "synch-rust#test");
  const testFiles = inputs(rust, rust.get("synch-rust#test"));
  for (const pkg of packages) {
    for (const target of pkg.targets.filter(target => target.kind.includes("test"))) {
      assert(testFiles.has(target.src_path), `Rust test plan misses ${target.src_path}`);
    }
  }
  for (const graph of [e2e, adaptive, release]) {
    for (const task of graph.values()) {
      const files = inputs(graph, task);
      const roots = new Set([resolve(task.directory)]);
      for (const root of roots) {
        const pkg = crates.get(root);
        const targets = pkg.targets.filter(target => !target.kind.includes("example") && !target.kind.includes("test"));
        for (const file of [pkg.manifest_path, ...targets.map(target => target.src_path)]) {
          assert(files.has(file), `${task.taskId} misses ${relative(".", file)}`);
        }
        for (const dep of pkg.dependencies) {
          if (dep.path && dep.kind !== "dev") roots.add(dep.path);
        }
      }
    }
  }
});

test("test-enabled Wasm hashes the data embedded from outside the Cargo workspace", () => {
  for (const [graph, id] of [[wasm, "sync-runtime-wasm#build:fixtures"], [adaptive, "sync-runtime-wasm#build:adaptive"]]) {
    const files = inputs(graph, graph.get(id));
    assert(files.has(resolve("apps/api/test/fixtures/replication.json")));
    assert(files.has(resolve("packages/sync-runtime/tests/fixtures/decisions.json")));
    assert(!files.has(resolve("crates/sync-native/src/lib.rs")));
  }
});

// The planner installs only the root workspace. Resolve local exports directly
// so this also works on a fresh checkout with no generated Wasm modules.
test("Turbo covers workspace imports reachable from each integration entry point", () => {
  const suites = {
    "@synch/sync-tests#integration:wasm": "tests/integration/clients/wasm",
    "@synch/sync-tests#integration:obsidian": "tests/integration/clients/obsidian",
    "@synch/sync-tests#integration:cli": "tests/integration/clients/cli",
    "@synch/sync-tests#integration:interop": "tests/integration/interop",
    "@synch/sync-tests#integration:transfer": "tests/integration/transfer",
    "@synch/sync-tests#integration:upgrade": "tests/integration/upgrade",
    "@synch/sync-tests#e2e:cli": "tests/e2e/cli",
    "@synch/api#test:e2e:bun": "apps/api/test/self-host",
    "@synch/api#test:integration:cloudflare": "apps/api/test/integration",
    "@synch/api#build:bun": "apps/api/src/deploy/targets/bun-community/main.ts",
    "//#ci:simulation": "apps/api/test/simulation/server.ts",
  };
  const graph = dryRun("exec", "turbo", "run", ...Object.keys(suites));
  const exports = new Map();
  for (const manifest of new Bun.Glob("packages/*/package.json").scanSync(".")) {
    const pkg = JSON.parse(readFileSync(manifest, "utf8"));
    for (const [key, value] of Object.entries(pkg.exports ?? {})) {
      exports.set(pkg.name + key.slice(1), resolve(dirname(manifest), value));
    }
  }
  const scanner = new Bun.Transpiler({ loader: "ts" });
  const missing = [];
  for (const [id, path] of Object.entries(suites)) {
    const files = inputs(graph, graph.get(id));
    const entries = path.endsWith(".ts") ? [path] : new Bun.Glob(path + "/**/*.test.ts").scanSync(".");
    const queue = new Set(Array.from(entries, file => resolve(file)));
    assert(queue.size, path);
    for (const file of queue) {
      if (!files.has(file)) missing.push(id + " needs " + relative(".", file));
      if (!/\.[cm]?[jt]s$/.test(file)) continue;
      for (const { path: specifier } of scanner.scanImports(readFileSync(file, "utf8"))) {
        if (specifier.startsWith("@synch/")) {
          const [scope, pkg, ...rest] = specifier.split("/");
          const entry = exports.get(specifier) ?? exports.get(scope + "/" + pkg + "/*")?.replace("*", rest.join("/"));
          assert(entry, specifier);
          queue.add(entry);
        } else if (specifier.startsWith(".")) {
          // Generated JS is checked through its producer's declared outputs.
          if (/\/wasm\/(vault-)?bindings\.js$/.test(specifier) || specifier.endsWith("/generated/server/server.js")) continue;
          queue.add(Bun.resolveSync(specifier, dirname(file)));
        }
      }
    }
  }
  assert.deepEqual(missing, []);
});
