import assert from "node:assert/strict";
import { test } from "bun:test";
import { coverage } from "./ci-sync-coverage.mjs";

const name = "independent-offline-restarts";
const cases = [{ name, legacy: true }, { name: "automatic-save" }];

test("a skipped shared case fails only its required hosts", () => {
  const results = [
    { name, host: "self-host" }, { name, host: "legacy" },
    { name: "automatic-save", host: "self-host" }, { name: "automatic-save", host: "cloudflare" },
  ];
  const { missing, table } = coverage("wasm", cases, results);
  assert.deepEqual(missing, ["cloudflare/" + name]);
  assert.match(table, /unsupported/);
  assert.deepEqual(coverage("wasm", cases, [...results, { name, host: "cloudflare" }]).missing, []);
  assert.deepEqual(coverage("rust", cases, []).missing, ["rust/" + name, "rust/automatic-save"]);
  assert.deepEqual(coverage("adaptive", cases, []).missing, ["native-plugin/" + name, "plugin/automatic-save"]);
  assert.deepEqual(coverage("adaptive", cases, [{ name, host: "native-plugin" }, { name: "automatic-save", host: "plugin" }]).missing, []);
});

test("both native API targets require every case, independently of Wasm and plugin coverage", () => {
  const results = cases.flatMap(({ name }) => [
    { name, host: "native-self-host" }, { name, host: "native-cloudflare" },
  ]);
  assert.deepEqual(coverage("native", cases, results).missing, []);
  for (const omitted of results) {
    const remaining = results.filter(result => result !== omitted);
    assert.deepEqual(coverage("native", cases, remaining).missing, [omitted.host + "/" + omitted.name]);
  }
  for (const host of ["self-host", "native-plugin"]) {
    assert.throws(() => coverage("native", cases, [{ name, host }]), /Unknown run/);
  }
});

test("rejects invalid or duplicate reports and removal of the platform sample", () => {
  const result = { name, host: "rust" };
  assert.throws(() => coverage("unknown", cases, []), /Unknown suite/);
  assert.throws(() => coverage("wasm", cases, [result]), /Unknown run/);
  assert.throws(() => coverage("rust", cases, [result, result]), /Duplicate/);
  assert.throws(() => coverage("adaptive", cases.slice(1), []), /Missing required/);
});
