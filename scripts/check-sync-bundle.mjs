import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { wasmBase64 } from "../packages/sync-runtime/src/wasm/bindings.js";
import { wasmBase64 as fixtures } from "../packages/sync-runtime/tests/wasm/crypto-fixtures.js";

const wasm = new WebAssembly.Module(Buffer.from(wasmBase64, "base64"));
const exports = WebAssembly.Module.exports(wasm).map(item => item.name);
const internal = /^(?:test[A-Z]|synccipher_|bytebudget_|realtimesession_|encryptedBlobSize$|syncruntime_(?:requestPull|tick|active|store)$)/;
assert.deepEqual(exports.filter(name => internal.test(name)), [], "Unexpected internal sync exports");

const paths = process.argv.slice(2);
assert(paths.length, "Pass at least one built application bundle");
for (const path of paths) {
  const bundle = readFileSync(path, "utf8");
  assert(bundle.includes(wasmBase64), path + " is missing the production sync module");
  assert(!bundle.includes(fixtures), path + " contains the test crypto module");
  console.log("Verified production sync module in " + path);
}
