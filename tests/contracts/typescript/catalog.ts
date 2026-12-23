import { readFileSync } from "node:fs";
import groups from "../scenarios/index.json";

// CI also reads the raw cases without installing the test workspace.
export const cases = groups.flatMap((group) => {
  const path = new URL(`../scenarios/${group}.json`, import.meta.url);
  const entries: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(entries) || !entries.length)
    throw new Error(`Invalid scenario group: ${group}`);
  return entries as unknown[];
});
