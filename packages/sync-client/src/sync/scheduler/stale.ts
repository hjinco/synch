import type { StalePushMutation } from "../push/pipeline";
import { SyncRealtimeError, type SyncRealtimeSession } from "../remote/realtime/protocol";
import type { SyncAutoLoopDeps } from "./contracts";

type RecoveryDeps = Pick<SyncAutoLoopDeps, "getSyncStore" | "isDeferredEntry" | "recoverEntryStates">;

export async function recoverStaleMutations(
  deps: RecoveryDeps,
  current: () => boolean,
  session: SyncRealtimeSession,
  mutations: StalePushMutation[],
): Promise<void> {
  let unresolved = await unresolvedStaleEntries(deps, mutations);
  if (!current() || unresolved.length === 0) return;
  if (deps.recoverEntryStates) {
    await deps.recoverEntryStates(session, unresolved);
    if (!current()) return;
    unresolved = await unresolvedStaleEntries(deps, mutations);
  }
  if (current() && unresolved.length > 0) {
    // An empty delta is not progress, even if unrelated entries committed.
    throw new SyncRealtimeError(
      "stale_revision",
      "Sync could not reconcile an outdated file revision. Local changes are preserved; retrying with backoff.",
    );
  }
}

async function unresolvedStaleEntries(
  deps: RecoveryDeps,
  mutations: StalePushMutation[],
): Promise<string[]> {
  const store = deps.getSyncStore();
  if (!store) throw new Error("Sync store is not initialized.");
  const unresolved: string[] = [];
  for (const mutation of mutations) {
    const pending = await store.getDirtyEntryMutation(mutation.entryId);
    if (pending && pending.baseRevision <= mutation.baseRevision && !await deps.isDeferredEntry?.(mutation.entryId)) {
      unresolved.push(mutation.entryId);
    }
  }
  return unresolved;
}
