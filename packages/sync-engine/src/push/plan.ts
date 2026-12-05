export interface PushInput {
  candidates: readonly { entryId: string; blocked: boolean }[];
  deferred: readonly string[];
  inFlight: readonly string[];
  limit: number;
  priority: boolean;
}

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

interface Revisions {
  expectedBaseRevision?: number;
  receivedBaseRevision?: number;
}

export function isMissingBlob(code: string) {
  return code === "blob_not_staged" || code === "blob_not_found";
}

export function planRejection(error: Revisions & { code: string; details?: Revisions }, reusedBase: boolean) {
  if (error.code === "stale_revision") {
    const expected = error.expectedBaseRevision ?? error.details?.expectedBaseRevision;
    const received = error.receivedBaseRevision ?? error.details?.receivedBaseRevision;
    if (typeof expected === "number" && typeof received === "number") {
      if (expected > received) return "stale";
      if (expected < received) return "conflict";
    }
  }
  if (reusedBase && isMissingBlob(error.code)) return "replace-base";
  return "fail";
}
