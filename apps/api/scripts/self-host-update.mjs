// Syncs a self-hosted Synch server repository (created by the Deploy to
// Cloudflare button, with apps/api contents at the repository root) with the
// upstream apps/api tree.
//
// Usage: bun --no-env-file self-host-update.mjs <upstream-api-dir> [repo-dir]
//
// The update workflow downloads the upstream tarball and runs THIS script from
// inside the tarball, so old clones always execute the latest sync logic. Only
// the thin workflow file itself is frozen.
//
// Sync contract:
// - Regular files are mirrored from upstream: added, updated, and deleted.
// - `.github/workflows/**` is never touched. GitHub rejects pushes made with
//   GITHUB_TOKEN that create or update workflow files (`workflows` permission
//   cannot be granted to it), so the workflow warns instead when upstream
//   workflows drift from the clone.
// - Merge wrangler.jsonc against the last upstream template before mirroring.
//   A conflict stops the workflow before any files change.
// - Local, non-committed artifacts (env files, node_modules, build output) are
//   left alone so the script is also safe to run in a working copy.
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { editConfig, isObject, parseObject } from "./self-host-jsonc.mjs";
import { mergeWrangler } from "./self-host-wrangler.mjs";

const PRESERVED_DIRS = [".github/workflows"];
const CONFIG = "wrangler.jsonc";
const STATE_FILE = ".github/self-host-sync.json";

// Never deleted from the clone even when absent upstream: local artifacts and
// secrets that are gitignored upstream but may exist in a working copy.
const LOCAL_ONLY_DIRS = [".git", "node_modules", ".wrangler", "dist", "coverage"];
const LOCAL_ONLY_FILE_PREFIXES = [".env", ".dev.vars"];
const LOCAL_ONLY_FILES = [".DS_Store"];

function isPreserved(relPath) {
  return (
    relPath === CONFIG ||
    PRESERVED_DIRS.some((dir) => relPath === dir || relPath.startsWith(`${dir}/`))
  );
}

function isLocalOnly(relPath) {
  if (relPath === STATE_FILE) return true;
  const segments = relPath.split("/");
  if (segments.some((segment) => LOCAL_ONLY_DIRS.includes(segment))) return true;
  const baseName = segments[segments.length - 1];
  // `.example` files (e.g. `.env.example`) are committed upstream, so they
  // must follow the normal mirror/delete lifecycle despite matching an env
  // file prefix.
  if (
    !baseName.endsWith(".example") &&
    LOCAL_ONLY_FILE_PREFIXES.some((prefix) => baseName.startsWith(prefix))
  ) {
    return true;
  }
  if (LOCAL_ONLY_FILES.includes(relPath) || LOCAL_ONLY_FILES.includes(baseName)) return true;
  return false;
}

// Local-only directories are pruned during traversal so a working-copy run
// never descends into `.git` or `node_modules`.
function listFiles(rootDir, relDir = "") {
  const absDir = path.join(rootDir, relDir);
  const files = [];
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    const relPath = relDir === "" ? entry.name : `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (LOCAL_ONLY_DIRS.includes(entry.name)) continue;
      files.push(...listFiles(rootDir, relPath));
    } else if (entry.isFile()) {
      files.push(relPath);
    }
  }
  return files;
}

function filesDiffer(a, b) {
  if (!existsSync(a) || !existsSync(b)) return true;
  return !readFileSync(a).equals(readFileSync(b));
}

function workflowDiffers(upstreamDir, repoDir, relPath) {
  const source = path.join(upstreamDir, relPath);
  const target = path.join(repoDir, relPath);
  if (relPath !== ".github/workflows/self-host-update.yml" || !existsSync(target)) {
    return filesDiffer(source, target);
  }
  // Existing installations intentionally keep tracking main. Report all other drift.
  const upstream = readFileSync(source, "utf8");
  const local = readFileSync(target, "utf8");
  const archive = "https://github.com/hjinco/synch/archive/refs/heads/";
  return (
    local !== upstream &&
    local !== upstream.replace(`${archive}api-latest.tar.gz`, `${archive}main.tar.gz`)
  );
}

function copyFile(srcAbs, dstAbs) {
  mkdirSync(path.dirname(dstAbs), { recursive: true });
  writeFileSync(dstAbs, readFileSync(srcAbs));
  chmodSync(dstAbs, statSync(srcAbs).mode & 0o777);
}

// Plan both writes before mirroring. Save only the public upstream template,
// never the deployment's values. Advance the baseline last so retries are safe.
function planWranglerUpdate(upstreamDir, repoDir) {
  const source = path.join(upstreamDir, CONFIG);
  const target = path.join(repoDir, CONFIG);
  const statePath = path.join(repoDir, STATE_FILE);
  if (!existsSync(source) || !existsSync(target)) {
    throw new Error(`Missing ${CONFIG}. Restore the deployment configuration before updating.`);
  }
  const state = existsSync(statePath)
    ? parseObject(readFileSync(statePath, "utf8"), STATE_FILE)
    : {};
  if (state.upstreamWrangler !== undefined && !isObject(state.upstreamWrangler)) {
    throw new Error(`Invalid upstreamWrangler in ${STATE_FILE}.`);
  }
  const upstream = parseObject(readFileSync(source, "utf8"), "upstream wrangler.jsonc");
  const text = readFileSync(target, "utf8");
  const local = parseObject(text, CONFIG);
  const merged = mergeWrangler(state.upstreamWrangler, local, upstream, warn);
  const updated = editConfig(text, local, merged);
  const writes = [];
  if (updated !== text) writes.push([CONFIG, updated]);
  if (!equal(state.upstreamWrangler, upstream)) {
    if (isObject(state.upstreamHashes)) {
      delete state.upstreamHashes[CONFIG];
      if (!Object.keys(state.upstreamHashes).length) delete state.upstreamHashes;
    }
    state.upstreamWrangler = upstream;
    writes.push([STATE_FILE, `${JSON.stringify(state, null, "\t")}\n`]);
  }
  return writes;
}

const warnings = [];

function warn(message) {
  warnings.push(message);
  console.warn(`WARNING: ${message}`);
}

function main() {
  const [upstreamArg, repoArg] = process.argv.slice(2);
  if (!upstreamArg) {
    console.error("Usage: bun --no-env-file self-host-update.mjs <upstream-api-dir> [repo-dir]");
    process.exit(2);
  }
  const upstreamDir = path.resolve(upstreamArg);
  const repoDir = path.resolve(repoArg ?? process.cwd());

  let writes;
  try {
    writes = planWranglerUpdate(upstreamDir, repoDir);
  } catch (error) {
    const message =
      `Wrangler update stopped before changing any files. ${error.message} ` +
      "Please open an issue at https://github.com/hjinco/synch/issues/new with the error message. " +
      "Remove sensitive information and do not attach your configuration files.";
    console.error(message);
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `## Synch self-host update failed\n\n${message}\n`,
      );
    }
    process.exitCode = 1;
    return;
  }

  const upstreamFiles = listFiles(upstreamDir);
  const upstreamSet = new Set(upstreamFiles);
  const changes = [];

  // Mirror upstream files into the clone, skipping preserved paths.
  for (const relPath of upstreamFiles) {
    if (isPreserved(relPath) || relPath === STATE_FILE) continue;
    const srcAbs = path.join(upstreamDir, relPath);
    const dstAbs = path.join(repoDir, relPath);
    if (!existsSync(dstAbs)) {
      copyFile(srcAbs, dstAbs);
      changes.push(`add: ${relPath}`);
    } else if (filesDiffer(srcAbs, dstAbs)) {
      copyFile(srcAbs, dstAbs);
      changes.push(`update: ${relPath}`);
    }
  }

  // Delete clone files that no longer exist upstream, keeping preserved
  // paths and local-only artifacts.
  for (const relPath of listFiles(repoDir)) {
    if (upstreamSet.has(relPath) || isPreserved(relPath) || isLocalOnly(relPath)) continue;
    rmSync(path.join(repoDir, relPath));
    changes.push(`delete: ${relPath}`);
  }

  // Warn when the clone's workflow files are behind upstream. They cannot be
  // synced automatically because GITHUB_TOKEN cannot push workflow changes.
  for (const dir of PRESERVED_DIRS) {
    const upstreamWorkflowDir = path.join(upstreamDir, dir);
    if (!existsSync(upstreamWorkflowDir)) continue;
    for (const relPath of listFiles(upstreamDir, dir)) {
      if (workflowDiffers(upstreamDir, repoDir, relPath)) {
        warn(
          `\`${relPath}\` changed upstream but cannot be updated automatically ` +
            "(GitHub Actions cannot push workflow file changes). Reinitialize it from " +
            "https://synch.run/self-hosting/.",
        );
      }
    }
  }

  for (const [relPath, contents] of writes) {
    const destination = path.join(repoDir, relPath);
    mkdirSync(path.dirname(destination), { recursive: true });
    writeFileSync(destination, contents);
    changes.push(`update: ${relPath}`);
  }

  for (const change of changes) {
    console.log(change);
  }
  if (changes.length === 0) {
    console.log("Already up to date.");
  }

  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    const lines = ["## Synch self-host update", ""];
    if (changes.length === 0) {
      lines.push("Already up to date.");
    } else {
      lines.push(`Synced ${changes.length} file change(s) from upstream.`);
    }
    if (warnings.length > 0) {
      lines.push("", "### Manual attention needed", "");
      for (const warning of warnings) {
        lines.push(`- ${warning}`);
      }
    }
    appendFileSync(summaryPath, `${lines.join("\n")}\n`);
  }
}

main();
