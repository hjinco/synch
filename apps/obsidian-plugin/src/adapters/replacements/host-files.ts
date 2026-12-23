import { Platform, type DataAdapter } from "obsidian";
import { checkCopy, PROBES, type CopyObservation } from "./files";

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
  return (
    suffix === ".source" || suffix === ".incoming" || (parent === ROOT && suffix === ".partial")
  );
}

// Concurrent downloads on one vault share a single probe. Retry I/O failures.
const checked = new WeakMap<DataAdapter, Promise<CopyObservation>>();

function useDirectWrites(observation: CopyObservation): boolean {
  return Platform.isMobileApp && observation === "overwritten";
}

function observeCopy(adapter: DataAdapter): Promise<CopyObservation> {
  const existing = checked.get(adapter);
  if (existing) return existing;
  const result = checkCopy(adapter).catch((error) => {
    checked.delete(adapter);
    throw error;
  });
  checked.set(adapter, result);
  return result;
}

export async function writeMode(
  adapter: DataAdapter,
): Promise<"protected" | "direct" | "unsupported"> {
  const observation = await observeCopy(adapter);
  if (observation === "protected") return "protected";
  return useDirectWrites(observation) ? "direct" : "unsupported";
}

// Report genuine native protection separately from mobile fallback support.
export async function supportsProtectedCopy(adapter: DataAdapter): Promise<boolean> {
  return (await observeCopy(adapter)) === "protected";
}

export async function requireCopy(adapter: DataAdapter): Promise<"protected" | "direct"> {
  const mode = await writeMode(adapter);
  if (mode === "unsupported") throw new Error("Storage cannot safely copy a file");
  return mode;
}
