import path from "node:path";
import { fileURLToPath } from "node:url";

function resolveAssetRoot(): string {
  // Compiled modules have virtual URLs. Docker ships assets beside the executable.
  if (globalThis.Bun?.isStandaloneExecutable) return path.dirname(process.execPath);

  const moduleDirectory = path.dirname(fileURLToPath(import.meta.url));
  return path.basename(moduleDirectory) === "dist"
    ? moduleDirectory
    : path.resolve(moduleDirectory, "../../../..");
}

const assetRoot = resolveAssetRoot();

/** Resolves files copied next to the production Bun bundle. */
export function resolveBunAsset(...segments: string[]): string {
  return path.resolve(assetRoot, ...segments);
}
