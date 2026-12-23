import { readdirSync } from "node:fs";
import groups from "../tests/contracts/scenarios/index.json" with { type: "json" };
import assert from "node:assert/strict";
import { test } from "bun:test";
import { cases as scenarios } from "../tests/contracts/typescript/catalog.ts";
import { coverage } from "./ci-sync-coverage.mjs";

test("every scenario group is registered exactly once", () => {
  const files = readdirSync(new URL("../tests/contracts/scenarios/", import.meta.url)).filter(
    (file) => file.endsWith(".json") && file !== "index.json",
  );
  assert.deepEqual(groups.map((group) => group + ".json").sort(), files.sort());
});

const name = "independent-offline-restarts";
const cases = [{ name, legacy: true }, { name: "automatic-save" }];

test("a skipped shared case fails only its required hosts", () => {
  const results = [
    { name, host: "self-host" },
    { name, host: "legacy" },
    { name: "automatic-save", host: "self-host" },
    { name: "automatic-save", host: "cloudflare" },
  ];
  const { missing, table } = coverage("wasm", cases, results);
  assert.deepEqual(missing, ["cloudflare/" + name]);
  assert.match(table, /unsupported/);
  assert.deepEqual(coverage("wasm", cases, [...results, { name, host: "cloudflare" }]).missing, []);
  assert.deepEqual(coverage("runtime", cases, []).missing, ["rust/" + name, "rust/automatic-save"]);
});

test("plugin coverage requires the mixed pair and every supported application scenario", () => {
  const userActions = new Set([
    "write",
    "writeUnnoticed",
    "manualSync",
    "delete",
    "rename",
    "reopen",
  ]);
  const results = scenarios
    .filter((s) => s.actions.every((a) => userActions.has(a.op)))
    .map(({ name }) => ({ name, host: "plugin" }));
  assert.deepEqual(coverage("interop", scenarios, []).missing, ["native-plugin/" + name]);
  assert.deepEqual(coverage("interop", scenarios, [{ name, host: "native-plugin" }]).missing, []);
  assert.throws(() => coverage("obsidian", cases, []), /Missing required/);
  assert.deepEqual(coverage("obsidian", scenarios, results).missing, []);
  for (const omitted of results) {
    const remaining = results.filter((result) => result !== omitted);
    assert.deepEqual(coverage("obsidian", scenarios, remaining).missing, [
      omitted.host + "/" + omitted.name,
    ]);
  }
});

test("both native API targets require every case, independently of Wasm and plugin coverage", () => {
  const results = cases.flatMap(({ name }) => [
    { name, host: "native-self-host" },
    { name, host: "native-cloudflare" },
  ]);
  assert.deepEqual(coverage("cli", cases, results).missing, []);
  for (const omitted of results) {
    const remaining = results.filter((result) => result !== omitted);
    assert.deepEqual(coverage("cli", cases, remaining).missing, [
      omitted.host + "/" + omitted.name,
    ]);
  }
  for (const host of ["self-host", "native-plugin"]) {
    assert.throws(() => coverage("cli", cases, [{ name, host }]), /Unknown run/);
  }
});

test("rejects invalid or duplicate reports and removal of the platform sample", () => {
  const result = { name, host: "rust" };
  assert.throws(() => coverage("unknown", cases, []), /Unknown suite/);
  assert.throws(() => coverage("wasm", cases, [result]), /Unknown run/);
  assert.throws(() => coverage("runtime", cases, [result, result]), /Duplicate/);
  assert.throws(() => coverage("interop", cases.slice(1), []), /Missing required/);
});
