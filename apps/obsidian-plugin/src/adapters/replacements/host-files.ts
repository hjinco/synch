import type { DataAdapter } from "obsidian";
import { checkCopy, PROBES, type CopyMode } from "./files";

export const ROOT = ".synch/replacements-v1/obsidian";
export const operationId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function isReplacementPath(path: string): boolean {
  const slash = path.lastIndexOf("/");
  const parent = path.slice(0, slash).toLowerCase();
  if (parent !== ROOT && parent !== PROBES && parent !== PROBES + "/live") return false;
  const name = path.slice(slash + 1).toLowerCase();
  if (!operationId.test(name.slice(0, 36))) return false;
  const suffix = name.slice(36);
  if (parent === PROBES + "/live") return suffix === ".bin";
  return suffix === ".source" || suffix === ".incoming" || (parent === ROOT && suffix === ".partial");
}

// Concurrent downloads on one vault share a single probe. Retry I/O failures.
const checked = new WeakMap<DataAdapter, Promise<CopyMode>>();

export function copyMode(adapter: DataAdapter): Promise<CopyMode> {
  const existing = checked.get(adapter);
  if (existing) return existing;
  const result = checkCopy(adapter).then((observation): CopyMode => {
    if (observation === "protected") return "protected";
    if (observation === "overwritten") return "checked";
    return "unsupported";
  }).catch(error => {
    checked.delete(adapter);
    throw error;
  });
  checked.set(adapter, result);
  return result;
}

export async function supportsProtectedCopy(adapter: DataAdapter): Promise<boolean> {
  return (await copyMode(adapter)) === "protected";
}

export async function requireCopy(adapter: DataAdapter): Promise<"protected" | "checked"> {
  const mode = await copyMode(adapter);
  if (mode === "unsupported") throw new Error("Storage cannot safely copy a file");
  return mode;
}
