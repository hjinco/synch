import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as production from "../packages/sync-runtime/src/bindings.js";
import * as adapter from "../packages/sync-runtime/src/adapter-bindings.js";

const drivers = ["testPull", "testPush"];
function wasmExports(bindings) {
  const module = new WebAssembly.Module(Buffer.from(bindings.wasmBase64, "base64"));
  return WebAssembly.Module.exports(module).map(item => item.name);
}

assert.deepEqual(Object.keys(adapter).sort(), [...Object.keys(production), ...drivers].sort());
assert.deepEqual(
  Object.getOwnPropertyNames(adapter.SyncRuntime.prototype).sort(),
  Object.getOwnPropertyNames(production.SyncRuntime.prototype).sort(),
);
const isDriver = name => /^test[A-Z]/.test(name);
assert.deepEqual(wasmExports(production).filter(isDriver), []);
assert.deepEqual(wasmExports(adapter).filter(isDriver).sort(), drivers);

const paths = process.argv.slice(2);
assert(paths.length, "Pass at least one built application bundle");
for (const path of paths) {
  const bundle = readFileSync(path, "utf8");
  assert(bundle.includes(production.wasmBase64), path + " is missing the production sync module");
  assert(!bundle.includes(adapter.wasmBase64), path + " includes the adapter test module");
  console.log("Verified production sync module in " + path);
}
