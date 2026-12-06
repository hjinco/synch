import type { ManifestDecision, ManifestEntry } from "./types";
import { runPlan } from "../../wasm/runtime";
import { choice, list } from "../../wasm/values";

export function selectManifest(entries: readonly ManifestEntry[]): ManifestDecision[] {
  return list(runPlan("selectManifest", entries), entries.length)
    .map(value => choice(value, "inspect", "supersede", "ignore"));
}
