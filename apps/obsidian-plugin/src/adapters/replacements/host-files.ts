import type { DataAdapter } from "obsidian";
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
  return suffix === ".source" || suffix === ".incoming" || (parent === ROOT && suffix === ".partial");
}

// A definitive probe result is useful to the sync engine before it starts a
// transfer. Share in-flight checks with diagnostics and retry I/O failures.
const observations = new WeakMap<DataAdapter, CopyObservation>();
const checking = new WeakMap<DataAdapter, Promise<CopyObservation>>();

export function protectedCopySupport(adapter: DataAdapter): boolean | undefined {
  const observation = observations.get(adapter);
  return observation === undefined ? undefined : observation === "protected";
}

export function observeProtectedCopy(adapter: DataAdapter, refresh = false): Promise<CopyObservation> {
  const active = checking.get(adapter);
  if (active) return active;
  const previous = observations.get(adapter);
  if (!refresh && previous !== undefined) return Promise.resolve(previous);
  const check = checkCopy(adapter).then(observation => {
    observations.set(adapter, observation);
    return observation;
  }).catch(error => {
    observations.delete(adapter);
    throw error;
  }).finally(() => {
    checking.delete(adapter);
  });
  checking.set(adapter, check);
  return check;
}

export async function supportsProtectedCopy(adapter: DataAdapter): Promise<boolean> {
  return await observeProtectedCopy(adapter) === "protected";
}

export async function requireCopy(adapter: DataAdapter): Promise<void> {
  if (!await supportsProtectedCopy(adapter)) throw new Error("Storage cannot safely copy a file");
}
