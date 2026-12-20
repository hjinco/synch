import assert from "node:assert/strict";
import { vaultPathAliasKey } from "../packages/sync-runtime/src/wasm/bindings.js";

// Compare the shipped Wasm module with the JS implementation used before migration.
// Run on Node with Unicode 16 when checking the compatibility baseline.
let checked = 0;
function compare(path) {
  const expected = path.normalize("NFC").toLowerCase();
  const actual = vaultPathAliasKey(path);
  if (actual !== expected) {
    const points = Array.from(path, (c) => "U+" + c.codePointAt(0).toString(16)).join(" ");
    assert.equal(actual, expected, `Unicode ${process.versions.unicode} mismatch for ${points}`);
  }
  checked++;
}

for (let point = 0; point <= 0x10ffff; point++) {
  if (point >= 0xd800 && point <= 0xdfff) continue;
  const char = String.fromCodePoint(point);
  compare(char);
  const decomposed = char.normalize("NFD");
  if (decomposed !== char) compare(decomposed);
  // Final sigma depends on the surrounding cased and case-ignorable characters.
  compare("AΣ" + char + "A");
  compare("A" + char + "Σ");
}
console.log(`Matched ${checked} path keys against JavaScript Unicode ${process.versions.unicode}.`);
