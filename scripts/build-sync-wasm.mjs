import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const [mode = "--all", ...extra] = process.argv.slice(2);
const builds = {
  "--all": ["runtime", "fixtures", "vault"],
  "--production": ["runtime", "vault"],
  "--runtime": ["runtime"],
  "--fixtures": ["fixtures"],
  "--vault": ["vault"],
  "--adaptive-e2e": ["fixtures", "vault"],
};
assert(
  Object.hasOwn(builds, mode) && !extra.length,
  `Expected one of ${Object.keys(builds).join(", ")}`,
);
const selected = builds[mode];

// Keep Cargo outputs separate as well as bindings. Concurrent builds must never
// publish a test-enabled binary to the plugin.
const adaptiveTest = mode === "--adaptive-e2e";
const target = join(root, "target", adaptiveTest ? "adaptive-e2e" : "");
// Adaptive CLI and Wasm builds can run together without sharing Cargo's release lock.
const testTarget = join(target, "test-wasm");
const runtime = join(root, "packages/sync-runtime");
const src = join(runtime, "src");
const wasm = join(src, "wasm");
const testWasm = adaptiveTest ? target : join(runtime, "tests/wasm");
const vaultWasm = adaptiveTest ? target : join(root, "packages/vault-crypto/src/wasm");
const cargoHome = process.env.CARGO_HOME || join(homedir(), ".cargo");
const sysroot = execFileSync("rustc", ["--print", "sysroot"], {
  cwd: root,
  encoding: "utf8",
}).trim();
const run = (command, args, env = process.env) =>
  execFileSync(command, args, { cwd: root, stdio: "inherit", env });

// Keep local checkout and Cargo registry paths out of the shipped module.
const buildEnv = {
  ...process.env,
  // Reduce duplicate code in both Wasm profiles without changing native builds.
  CARGO_PROFILE_RELEASE_CODEGEN_UNITS: "1",
  CARGO_PROFILE_VAULT_CRYPTO_RELEASE_CODEGEN_UNITS: "1",
  CARGO_ENCODED_RUSTFLAGS: [
    ...(adaptiveTest ? ["--cfg=synch_adaptive_e2e"] : []),
    "--remap-path-prefix=" + root + "=./",
    "--remap-path-prefix=" + cargoHome + "=/cargo",
    "--remap-path-prefix=" + sysroot + "=/rust",
  ].join("\x1f"),
};
const cargoBuild = ["build", "--locked", "--target", "wasm32-unknown-unknown"];
const syncBuild = [...cargoBuild, "--release", "-p", "sync-runtime-wasm", "--lib"];
const modules = [];
if (selected.includes("runtime")) {
  run("cargo", [...syncBuild, "--target-dir", target], buildEnv);
  modules.push(["bindings", target, "release/sync_runtime_wasm.wasm", wasm]);
}
if (selected.includes("fixtures")) {
  run("cargo", [...syncBuild, "--features", "test-support", "--target-dir", testTarget], buildEnv);
  modules.push(["bindings", testTarget, "release/sync_runtime_wasm.wasm", testWasm]);
}
if (selected.includes("vault")) {
  run(
    "cargo",
    [
      ...cargoBuild,
      "--target-dir",
      target,
      "--profile",
      "vault-crypto-release",
      "-p",
      "vault-crypto",
    ],
    buildEnv,
  );
  modules.push(["vault-bindings", target, "vault-crypto-release/vault_crypto.wasm", vaultWasm]);
}

// Multiple consumers can build concurrently in the same workspace.
const out = mkdtempSync(join(target, "sync-runtime-bindings-"));
process.on("exit", () => rmSync(out, { recursive: true, force: true }));
function publish(path, file, content) {
  const staged = join(out, file + ".tmp");
  writeFileSync(staged, content);
  renameSync(staged, path);
}

// The pinned web target emits one-line function and constructor headers.
// Check against its public declarations so a format change fails the build.
function deferInitialization(source, name) {
  const declarations = readFileSync(join(out, name + ".d.ts"), "utf8");
  const expected = declarations.match(
    /^(?:export function \w+|    constructor|    static \w+)(?=\()/gm,
  );
  const guarded = [];
  const code = source.replace(
    /^(export function \w+|    constructor)\(.*\) \{$/gm,
    (header, entry) => {
      guarded.push(entry);
      const indent = entry.startsWith("export") ? "    " : "        ";
      return header + "\n" + indent + "ensureInitialized();";
    },
  );
  const byName = (a, b) => a.localeCompare(b);
  assert.deepEqual(
    guarded.sort(byName),
    expected.filter((entry) => entry !== "export function initSync").sort(byName),
    "Unexpected wasm-bindgen entry points. Check lazy initialization.",
  );
  return (
    code +
    `
export function ensureInitialized() {
    if (wasm !== undefined) return;
    initSync({ module: decodeWasm() });
}
`
  );
}

// The no-modules target encloses the glue in its own scope. Instantiate it per
// operation so an outstanding Web Crypto promise keeps only its own memory alive.
function vaultBindings(source, extension) {
  if (extension === "d.ts") {
    const namespace = source.match(/^declare namespace wasm_bindgen \{[\s\S]*?^\}/m);
    assert(namespace, "Missing wasm-bindgen namespace declaration");
    return (
      namespace[0].replace(/\bany\b/g, "unknown") +
      "\nexport declare function createVaultBindings(): typeof wasm_bindgen;\n"
    );
  }
  return `
let compiledModule;
export function createVaultBindings() {
    if (compiledModule === undefined) {
        compiledModule = new WebAssembly.Module(decodeWasm());
    }
    ${source}
    wasm_bindgen.initSync({ module: compiledModule });
    return wasm_bindgen;
}
`;
}

// Older Obsidian webviews still need the string decoder.
const decoder = `
function decodeWasm() {
    if (typeof Uint8Array.fromBase64 === "function") return Uint8Array.fromBase64(wasmBase64);
    // Uint8Array.from on a string can allocate a large temporary array in V8.
    const binary = atob(wasmBase64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}
`;

// Obsidian's bundle checker can overflow its stack on a single multi-MB Base64 run.
// Both decoders above ignore line breaks.
function wrapBase64(base64) {
  const width = 4096;
  const lines = [];
  for (let i = 0; i < base64.length; i += width) {
    lines.push(base64.slice(i, i + width));
  }
  return lines.join("\n");
}

function deduplicateFunctions(input) {
  const output = join(out, "optimized.wasm");
  // Restrict Binaryen to the runtime's Wasm features. Newer encodings such
  // as compact imports are unsupported in some Obsidian WebViews.
  run("node", [
    fileURLToPath(import.meta.resolve("binaryen/bin/wasm-opt")),
    input,
    "--enable-bulk-memory",
    "--enable-reference-types",
    "--enable-multivalue",
    "--enable-sign-ext",
    "--enable-nontrapping-float-to-int",
    "--duplicate-function-elimination",
    "--converge",
    "-o",
    output,
  ]);
  return output;
}

for (const [name, buildDir, module, dest] of modules) {
  const isVaultCrypto = name === "vault-bindings";
  run("wasm-bindgen", [
    "--target",
    isVaultCrypto ? "no-modules" : "web",
    "--omit-default-module-path",
    "--remove-name-section",
    "--remove-producers-section",
    "--out-dir",
    out,
    "--out-name",
    name,
    join(buildDir, "wasm32-unknown-unknown", module),
  ]);

  // Both hosts bundle JS. Embedding the bytes also keeps Obsidian's single-file release offline.
  const input = join(out, name + "_bg.wasm");
  const base64 = readFileSync(deduplicateFunctions(input)).toString("base64");
  const embedded = isVaultCrypto ? base64 : wrapBase64(base64);
  const header =
    "// Generated by pnpm build:wasm. Edit crates/ or scripts/build-sync-wasm.mjs and rebuild.\n";
  mkdirSync(dest, { recursive: true });
  for (const [extension, extra] of [
    ["js", decoder + `export const wasmBase64 = ${JSON.stringify(embedded)};`],
    [
      "d.ts",
      "export declare const wasmBase64: string;" +
        (isVaultCrypto ? "" : "\nexport declare function ensureInitialized(): void;"),
    ],
  ]) {
    // Adaptive E2E redirects only JS at runtime and uses the normal declarations.
    if (adaptiveTest && extension === "d.ts") continue;
    const file = name + "." + extension;
    let source = readFileSync(join(out, file), "utf8").replace(
      /^ *\/\* (?:tslint:disable|eslint-disable) \*\/\n/gm,
      "",
    );
    // Host type paths in Rust are relative to src/wasm.
    if (dest === testWasm && extension === "d.ts") {
      source = source.replaceAll("import('../", "import('../../src/");
    }
    // wasm-bindgen emits untyped externrefs in the raw Wasm exports. Keep them
    // opaque while preserving the typed public functions above InitOutput.
    const bindings = isVaultCrypto
      ? vaultBindings(source, extension)
      : extension === "d.ts"
        ? source.replace(/export interface InitOutput \{[^}]*\}/, (abi) =>
            abi
              // Only the JS glue calls these closure trampolines. Their Rust crate hashes vary across builds.
              .replace(
                /^ +readonly wasm_bindgen_[0-9a-f]{16}___convert__closures_____invoke___.*;\n/gm,
                "",
              )
              .replace(/\bany\b/g, "unknown"),
          )
        : deferInitialization(source, name);
    publish(join(dest, file), file, header + bindings + "\n" + extra + "\n");
  }
}

if (!selected.includes("runtime")) process.exit(0);

// Materialize Rust defaults at build time so importing settings stays lazy.
const rules = await import(pathToFileURL(join(wasm, "bindings.js")).href);
const defaults = [
  ["DEFAULT_SYNC_FILE_RULES", "SyncFileRules", rules.normalizeSyncFileRules(undefined)],
  [
    "DEFAULT_VAULT_CONFIG_SYNC_RULES",
    "VaultConfigSyncRules",
    rules.normalizeVaultConfigSyncRules(undefined),
  ],
];
publish(
  join(src, "rules/defaults.ts"),
  "defaults.ts",
  [
    "// Generated by pnpm build:wasm from crates/sync-rules/src/settings.rs.",
    'import type { SyncFileRules, VaultConfigSyncRules } from "./types";',
    ...defaults.map(
      ([name, type, value]) =>
        `\nexport const ${name}: ${type} = ${JSON.stringify(value, null, 2)};`,
    ),
    "",
  ].join("\n"),
);
