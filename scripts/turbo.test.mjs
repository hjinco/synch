import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, join, relative, resolve, sep } from "node:path";
import { test } from "bun:test";

// Check what Turbo actually schedules and hashes. Custom Cargo commands do
// not all inherit the built-in build task's transitive inputs.
function plan(script) {
  // Use pnpm's actual entry point, which can be a native binary or a JS
  // file behind a Windows .cmd shim.
  const pnpm = process.env.npm_execpath ?? "pnpm";
  const [command, ...args] = /\.[cm]?js$/i.test(pnpm)
    ? [process.env.npm_node_execpath ?? "node", pnpm]
    : [pnpm];
  const { tasks } = JSON.parse(
    execFileSync(command, [...args, "-s", "run", script, "--dry=json"], { encoding: "utf8" }),
  );
  return new Map(tasks.map((task) => [task.taskId, task]));
}

const wasm = plan("build:wasm");
const e2e = plan("build:e2e");
const adaptive = plan("build:adaptive");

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

test("the API and plugin consume only production modules", () => {
  const vault = plan("build:wasm:vault");
  assert.deepEqual([...vault.keys()], ["vault-crypto#build"]);
  const plugin = plan("build:plugin");
  const bundle = plugin.get("@synch/obsidian-plugin#build:bundle");
  assert.equal(bundle.resolvedTaskDefinition.cache, false);
  assert.deepEqual(bundle.dependencies.filter((id) => id.endsWith("#build")).sort(), [
    "sync-runtime-wasm#build",
    "vault-crypto#build",
  ]);
  assert(!plugin.has("sync-runtime-wasm#build:fixtures"));
  for (const task of [...vault.values(), ...wasm.values(), ...plugin.values()]) {
    if (task !== bundle && !task.taskId.endsWith("#source")) {
      assert.equal(task.hash, e2e.get(task.taskId).hash, task.taskId);
    }
  }
});

test("adaptive binaries and bindings stay out of production and ordinary tests", () => {
  assert.equal(adaptive.size, 2);
  for (const task of adaptive.values()) {
    assert(task.outputs.length);
    for (const output of task.outputs) {
      assert(join(task.directory, output).startsWith(join("target", "adaptive-e2e") + sep), output);
    }
  }
});

function inputs(plan, task) {
  const files = new Set(Object.keys(task.inputs).map((file) => resolve(task.directory, file)));
  for (const id of task.dependencies) {
    for (const file of inputs(plan, plan.get(id))) files.add(file);
  }
  return files;
}

test("every local Cargo dependency contributes to the consuming task hash", () => {
  const { packages } = JSON.parse(
    execFileSync("cargo", ["metadata", "--locked", "--no-deps", "--format-version=1"]),
  );
  const crates = new Map(packages.map((pkg) => [dirname(pkg.manifest_path), pkg]));
  for (const graph of [e2e, adaptive]) {
    for (const task of graph.values()) {
      const files = inputs(graph, task);
      const roots = new Set([resolve(task.directory)]);
      if (task.taskId === "sync-runtime-wasm#build:adaptive")
        roots.add(resolve("crates/vault-crypto"));
      for (const root of roots) {
        const pkg = crates.get(root);
        const targets = pkg.targets.filter((target) => !target.kind.includes("example"));
        for (const file of [pkg.manifest_path, ...targets.map((target) => target.src_path)]) {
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
  for (const [graph, id] of [
    [wasm, "sync-runtime-wasm#build:fixtures"],
    [adaptive, "sync-runtime-wasm#build:adaptive"],
  ]) {
    const files = inputs(graph, graph.get(id));
    assert(files.has(resolve("apps/api/test/fixtures/replication.json")));
    assert(files.has(resolve("packages/sync-runtime/tests/fixtures/decisions.json")));
    assert(!files.has(resolve("crates/sync-native/src/lib.rs")));
  }
});
