import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = fileURLToPath(new URL("../../", import.meta.url));
const plugin = "apps/obsidian-plugin";
const filter = "@synch/obsidian-plugin...";
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { review: { type: "boolean" }, check: { type: "boolean" }, artifacts: { type: "string" } },
});
if (values.review && (positionals.length || values.check || values.artifacts)) throw new Error("Use --review alone");
if (!values.review && (positionals.length > 1 || (!values.check && !positionals.length))) {
  throw new Error("Usage: export.mjs --review | [--check] [--artifacts <directory>] [source-directory]");
}
const output = positionals.length ? resolve(positionals[0]) : null;
const artifacts = values.artifacts ? resolve(values.artifacts) : null;
for (const dir of [output, artifacts]) {
  if (dir && existsSync(dir)) {
    throw new Error(`Choose a new output directory. Already exists: ${dir}`);
  }
}
const files = ["main.js", "manifest.json", "styles.css"];
const wasmModules = [
  "packages/sync-runtime/src/wasm/bindings.js",
  "packages/vault-crypto/src/wasm/vault-bindings.js",
];
const apiBaseUrl = process.env.API_BASE_URL?.trim() || "https://api.synch.run";
const endpoint = new URL(apiBaseUrl);
if (endpoint.protocol !== "https:" || endpoint.origin !== apiBaseUrl) {
  throw new Error("API_BASE_URL must be a public HTTPS origin without a trailing slash.");
}

const commit = execFileSync("git", ["rev-parse", "--verify", "HEAD^{commit}"], {
  cwd: root, encoding: "utf8",
}).trim();

// Do not let the caller's workspace binaries or vault destination affect either build.
const env = {
  ...process.env,
  // pnpm/action-setup can itself install pnpm under an external node_modules.
  PATH: process.env.PATH.split(delimiter)
    .filter((path) => !(path.startsWith(root) && path.includes("node_modules")))
    .join(delimiter),
};
delete env.API_BASE_URL;
delete env.OBSIDIAN_PLUGIN_DIR;

const temp = realpathSync(mkdtempSync(join(tmpdir(), "synch-obsidian-")));
try {
  if (values.review) reviewWorkingTree();
  else verifyRelease();
} finally {
  rmSync(temp, { recursive: true, force: true });
}

function reviewWorkingTree() {
  // Stage uncommitted edits and new files without copying ignored .env files,
  // node_modules, generated test bindings or previous builds.
  const source = join(temp, "obsidian-source");
  const assets = join(temp, "obsidian-assets");
  const paths = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
  });
  const included = new Set();
  for (const file of paths.split("\0")) {
    for (let path = file; path && path !== "." && !included.has(path); path = dirname(path)) {
      included.add(path);
    }
  }
  mkdirSync(source);
  exportWorkspace(root, source, (path) => included.has(relative(root, path)));
  for (const path of wasmModules) cpSync(join(root, path), join(source, path));
  execFileSync("pnpm", ["-C", plugin, "exec", "bun", "--no-env-file", "esbuild.config.mjs", "production", assets], {
    cwd: root, stdio: "inherit", env: { ...env, API_BASE_URL: apiBaseUrl, OBSIDIAN_PLUGIN_DIR: "" },
  });
  const reviewEnv = { ...env, RUNNER_TEMP: temp, GITHUB_REPOSITORY: env.GITHUB_REPOSITORY || "hjinco/synch" };
  delete reviewEnv.GITHUB_TOKEN;
  delete reviewEnv.GH_TOKEN;
  for (const script of ["fetch-obsidian-scanner", "review-obsidian-release"]) {
    execFileSync("bash", [`.github/scripts/${script}.sh`], { cwd: root, stdio: "inherit", env: reviewEnv });
  }
}

function verifyRelease() {
  const original = join(temp, "original");
  const source = join(temp, "source");
  const verification = join(temp, "verification");
  mkdirSync(original);
  mkdirSync(source);
  console.log(`Preparing ${commit} for ${apiBaseUrl}`);
  const archive = join(temp, "source.tar");
  execFileSync("git", ["archive", "--format=tar", "-o", archive, commit], { cwd: root });
  execFileSync("tar", ["-xf", archive, "-C", original]);

  exportWorkspace(original, source);
  buildOriginal(original);
  for (const path of wasmModules) {
    cpSync(join(original, path), join(source, path));
  }
  cpSync(source, verification, { recursive: true });
  buildExport(source, verification);

  if (values.check) {
    for (const command of ["lint", "typecheck", "test"]) {
      execFileSync("pnpm", [command], { cwd: verification, stdio: "inherit", env });
    }
  }
  compareBuilds(original, verification);
  if (artifacts) {
    mkdirSync(artifacts);
    for (const file of files) {
      cpSync(join(verification, file), join(artifacts, file));
    }
  }
  if (output) {
    // Only remove a directory we created ourselves if the final copy fails.
    mkdirSync(dirname(output), { recursive: true });
    mkdirSync(output);
    try {
      cpSync(source, output, { recursive: true });
    } catch (error) {
      rmSync(output, { recursive: true, force: true });
      throw error;
    }
    console.log(`Verified release source: ${output}`);
  }
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function writeJson(path, value) {
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
}

function exportWorkspace(original, source, filterPath) {
  const projects = JSON.parse(
    execFileSync(
      "pnpm",
      ["--filter", filter, "--fail-if-no-match", "list", "--depth", "-1", "--json"],
      { cwd: original, env, encoding: "utf8" },
    ),
  );
  const directories = projects.map(({ path }) => relative(original, path)).sort();
  assert(directories.includes(plugin), "Missing Obsidian workspace");
  console.log("Including", directories.join(", "));

  // Keep the original resolutions, including peer dependency versions.
  for (const path of [
    ...directories,
    "crates",
    "Cargo.toml",
    "Cargo.lock",
    "rust-toolchain.toml",
    "scripts/build-sync-wasm.mjs",
    "scripts/test-setup.mjs",
    "pnpm-workspace.yaml",
    "pnpm-lock.yaml",
    "tsconfig.base.json",
    ".bun-version",
    ".oxlintrc.json",
    "eslint.config.mjs",
    "manifest.json",
    "versions.json",
    "LICENSE",
    "README.md",
    "CONTRIBUTING.md",
    "docs/i18n",
    ".github/assets",
    "scripts/obsidian-release/build.mjs",
  ]) {
    cpSync(join(original, path), join(source, path), { recursive: true, filter: filterPath });
  }

  // Only crates/ is copied into the export. Prune dependencies of omitted
  // workspace members while retaining locked versions for the shared crates.
  const cargoManifest = join(source, "Cargo.toml");
  const cargo = readFileSync(cargoManifest, "utf8");
  const members = /^members\s*=\s*\[[^\]]*\]/m;
  assert.match(cargo, members, "Missing Cargo workspace members");
  writeFileSync(cargoManifest, cargo.replace(members, 'members = ["crates/*"]'));
  execFileSync("cargo", ["update", "--workspace"], { cwd: source, env, stdio: "inherit" });

  const manifest = readJson(join(source, "manifest.json"));
  const versions = readJson(join(source, "versions.json"));
  assert.deepEqual(manifest, readJson(join(source, plugin, "manifest.json")));
  assert.deepEqual(versions, readJson(join(source, plugin, "versions.json")));
  assert.equal(manifest.version, readJson(join(source, plugin, "package.json")).version);
  assert.equal(versions[manifest.version], manifest.minAppVersion);

  const workspace = readJson(join(original, "package.json"));
  workspace.scripts = {
    build: "bun --no-env-file scripts/obsidian-release/build.mjs",
    "build:wasm": "bun --no-env-file scripts/build-sync-wasm.mjs",
    lint: `${workspace.scripts.lint} && pnpm lint:obsidian`,
    "lint:obsidian": workspace.scripts["lint:obsidian"],
    test: "pnpm -r --parallel --if-present run test",
    typecheck: "pnpm -r --if-present run typecheck",
  };
  writeJson(join(source, "package.json"), workspace);
  writeJson(join(source, "release-source.json"), { commit, apiBaseUrl });
  writeFileSync(join(source, ".gitignore"), "target/\nnode_modules/\ndist/\n.env\n/main.js\n/styles.css\n");
}

function buildOriginal(original) {
  execFileSync("pnpm", ["--filter", ".", "--filter", filter, "install", "--frozen-lockfile"], {
    cwd: original, stdio: "inherit", env,
  });
  // Both release builds must regenerate their own Wasm, independent of Turbo.
  execFileSync("pnpm", ["-C", plugin, "build"], {
    cwd: original, stdio: "inherit", env: { ...env, API_BASE_URL: apiBaseUrl },
  });
}

function buildExport(source, verification) {
  const options = { cwd: verification, stdio: "inherit", env };
  execFileSync("pnpm", ["install", "--frozen-lockfile"], options);
  execFileSync("pnpm", ["build"], options);

  // Reproduce the shipped modules from the exported Rust sources and generate test fixtures.
  execFileSync("pnpm", ["build:wasm"], options);
  for (const path of wasmModules) {
    for (const file of [path, path.replace(/\.js$/, ".d.ts")]) {
      assert.equal(sha256(join(verification, file)), sha256(join(source, file)), `Wasm build differs for ${file}`);
    }
  }
}

function compareBuilds(original, verification) {
  for (const file of files) {
    const expected = sha256(join(original, plugin, "dist", file));
    const actual = sha256(join(verification, file));
    assert.equal(actual, expected, `Release build differs for ${file}`);
    console.log(`${actual}  ${file}`);
  }
}

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}
