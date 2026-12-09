import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { wasmBase64 } from "../packages/sync-runtime/src/bindings.js";
import { wasmBase64 as fixtures } from "../packages/sync-runtime/src/crypto-fixtures.js";

const wasm = new WebAssembly.Module(Buffer.from(wasmBase64, "base64"));
const exports = WebAssembly.Module.exports(wasm).map(item => item.name);
assert.deepEqual(exports.filter(name => /^(?:test[A-Z]|synccipher_|encryptedBlobSize$|syncruntime_requestPull$)/.test(name)), [], "Unexpected test exports");

const paths = process.argv.slice(2);
assert(paths.length, "Pass at least one built application bundle");
for (const path of paths) {
  const bundle = readFileSync(path, "utf8");
  assert(bundle.includes(wasmBase64), path + " is missing the production sync module");
  assert(!bundle.includes(fixtures), path + " contains the test crypto module");
  console.log("Verified production sync module in " + path);
}
