import { canSkipHash } from "../reconcile/local";
import { referencesBaseBlob } from "./mutation";
import type { PushInput, RejectionInput, RejectionPlan, UploadInput } from "../../contracts/push";

// While a priority owner is in flight, wait for it before admitting normal work.
export function planPush(input: PushInput) {
  const deferred = new Set(input.deferred);
  const inFlight = new Set(input.inFlight);
  const ready = input.candidates.filter(item => !item.blocked && !deferred.has(item.entryId));
  return {
    loadRegular: input.priority && !ready.length,
    entryIds: ready.filter(item => !inFlight.has(item.entryId)).slice(0, input.limit).map(item => item.entryId),
  };
}

export function planUpload({ mutation, path, local, stat, oversized }: UploadInput) {
  return {
    reuseBase: referencesBaseBlob(mutation),
    blockOversized: oversized && !!stat && local?.path === path && local.hash === mutation.hash && canSkipHash(local, stat),
  };
}

export function planRejection(input: RejectionInput): RejectionPlan {
  const { code, expected, received, mutation } = input;
  if (code === "stale_revision" && expected !== null && received !== null) {
    if (expected > received) return { action: "stale", forgetBlob: false };
    if (expected < received) return { action: "conflict", forgetBlob: false };
  }
  const forgetBlob = code === "blob_not_staged" || code === "blob_not_found";
  return { action: forgetBlob && referencesBaseBlob(mutation) ? "replace-base" : "fail", forgetBlob };
}
