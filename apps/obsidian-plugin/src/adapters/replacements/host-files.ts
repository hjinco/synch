import type { DataAdapter } from "obsidian";
import { checkCopy, PROBES } from "./files";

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

const checked = new WeakSet<DataAdapter>();

export async function requireCopy(adapter: DataAdapter): Promise<void> {
  if (!checked.has(adapter)) {
    if (await checkCopy(adapter) !== "protected") throw new Error("Storage cannot safely copy a file");
    checked.add(adapter);
  }
}
