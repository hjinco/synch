import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readEnvLockfile,
  readWantedLockfile,
  writeEnvLockfile,
  writeWantedLockfile,
} from "@pnpm/lockfile.fs";
import { pruneSharedLockfile } from "@pnpm/lockfile.pruner";

const apiPath = "apps/api";

// The standalone template uses pnpm's default install settings.
const settings = { autoInstallPeers: true, excludeLinksFromLockfile: false };
const sections = ["devDependencies", "dependencies", "optionalDependencies"];

function importerEntries(manifest) {
  // pnpm auto-installs peers unless an explicit declaration takes precedence.
  const result = new Map();
  for (const [name, spec] of Object.entries(manifest.peerDependencies ?? {})) {
    result.set(name, { section: "dependencies", spec });
  }
  for (const section of sections) {
    for (const [name, spec] of Object.entries(manifest[section] ?? {})) {
      result.set(name, { section, spec });
    }
  }
  return result;
}

export async function syncApiLockfile(root, checkOnly = false) {
  const apiDir = join(root, apiPath);
  const manifest = JSON.parse(readFileSync(join(apiDir, "package.json"), "utf8"));
  // pnpm 12 locks the package manager separately from application dependencies.
  const environment = await readEnvLockfile(root);
  const manager = environment?.importers["."].packageManagerDependencies?.pnpm;
  if (!manager || manifest.packageManager !== `pnpm@${manager.specifier}`) {
    throw new Error("Align apps/api packageManager with the workspace and run pnpm install.");
  }

  const lock = await readWantedLockfile(root, {
    ignoreIncompatible: false,
    wantedVersions: ["9.0"],
  });
  const api = lock?.importers[apiPath];
  if (!api) throw new Error("Missing apps/api in pnpm-lock.yaml. Run pnpm install.");

  const remaining = importerEntries(manifest);
  for (const section of sections) {
    for (const [name, ref] of Object.entries(api[section] ?? {})) {
      if (ref.startsWith("link:") || ref.startsWith("file:")) {
        throw new Error(`Standalone API installs cannot resolve ${name} from ${ref}.`);
      }
      const entry = remaining.get(name);
      if (entry?.section !== section || entry.spec !== api.specifiers[name]) {
        throw new Error(
          `apps/api ${section}.${name} differs from pnpm-lock.yaml. Run pnpm install.`,
        );
      }
      remaining.delete(name);
    }
  }
  if (remaining.size) {
    throw new Error(
      `Missing apps/api dependencies in pnpm-lock.yaml (${[...remaining.keys()].join(", ")}). Run pnpm install.`,
    );
  }

  // Start traversal at the API alone. pnpm follows the locked peer variants
  // and optional dependencies without resolving versions against the registry.
  const standalone = pruneSharedLockfile(
    {
      // Workspace overrides and other root configuration are absent in the template.
      lockfileVersion: lock.lockfileVersion,
      settings,
      packages: lock.packages,
      importers: { ".": api },
    },
    {
      warn(message) {
        throw new Error(message);
      },
    },
  );

  async function writeStandalone(dir) {
    await writeEnvLockfile(dir, environment);
    await writeWantedLockfile(dir, standalone);
  }

  if (!checkOnly) {
    await writeStandalone(apiDir);
    return;
  }

  // Compare pnpm's canonical output without touching the checked-in file.
  const temp = mkdtempSync(join(tmpdir(), "synch-api-lockfile-"));
  try {
    await writeStandalone(temp);
    const current = join(apiDir, "pnpm-lock.yaml");
    const expected = readFileSync(join(temp, "pnpm-lock.yaml"));
    if (!existsSync(current) || !expected.equals(readFileSync(current))) {
      throw new Error("apps/api/pnpm-lock.yaml is out of date. Run pnpm sync:api-lockfile.");
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
