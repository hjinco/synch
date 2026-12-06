import { canSkipHash } from "../../entries";
import { runPlan } from "../../wasm/runtime";
import { choice, flag, list, record } from "../../wasm/values";
import type { PushInput, RejectionInput, RejectionPlan, UploadInput } from "./types";

export function planPush(input: PushInput) {
  const plan = record(runPlan("planPush", input));
  return {
    loadRegular: flag(plan.loadRegular),
    entryIds: list(plan.entryIds).map(id => {
      if (typeof id !== "string") throw new Error("Invalid push entry ID");
      return id;
    }),
  };
}

export function planUpload({ mutation, path, local, stat, oversized }: UploadInput) {
  // Use the same stat evidence as local reconciliation before trusting a cached hash.
  const cachedHash = stat && local?.path === path && canSkipHash(local, stat) ? local.hash : null;
  const plan = record(runPlan("planUpload", { mutation, oversized, cachedHash }));
  return { reuseBase: flag(plan.reuseBase), blockOversized: flag(plan.blockOversized) };
}

export function planRejection(input: RejectionInput): RejectionPlan {
  const plan = record(runPlan("planRejection", input));
  return {
    action: choice(plan.action, "stale", "conflict", "replace-base", "fail"),
    forgetBlob: flag(plan.forgetBlob),
  };
}
