import { syncStateCoordinator, syncStateKeys, type SyncStateSnapshot } from "../../state/concurrency/coordinator";
import type { SyncReconcileEntryState, SyncReconcileEntryUpdate } from "../../store/records";
import type { SyncLocalEntryStore, SyncReconcileStore } from "../../store/ports";

export type SyncLocalReconcileStore = SyncReconcileStore & Pick<SyncLocalEntryStore, "clearLocalState">;

export async function applyScan(
  store: SyncLocalReconcileStore,
  snapshot: SyncReconcileEntryState[],
  updates: SyncReconcileEntryUpdate[],
  baselines: Map<string, SyncReconcileEntryUpdate>,
  excludedEntryIds: string[],
  prepared: SyncStateSnapshot,
  checkSelection?: () => void,
): Promise<void> {
  if (!updates.length && !baselines.size) return;
  const remaining: SyncReconcileEntryUpdate[] = [];
  for (const update of updates) {
    const baseline = baselines.get(update.entryId);
    if (baseline) baselines.set(update.entryId, { ...baseline, ...update });
    else remaining.push(update);
  }
  const updatedIds = new Set([...baselines.keys(), ...remaining.map((update) => update.entryId)]);
  const affected = snapshot.filter((entry) => updatedIds.has(entry.entryId));
  await syncStateCoordinator(store).run(syncStateKeys({
    entryIds: [...updatedIds],
    paths: [
      ...affected.flatMap((entry) => [entry.local?.path, entry.remote?.path]),
      ...updates.map((update) => update.local?.path),
      ...Array.from(baselines.values(), (update) => update.local?.path),
    ],
  }), async () => {
    checkSelection?.();
    // Clear excluded local copies only after validating the scan snapshot,
    // under the same coordination as the rest of the reconcile updates.
    for (const entryId of excludedEntryIds) await store.clearLocalState(entryId);
    // A reused path must change owners in one transaction, even across
    // normal scan chunk boundaries.
    if (baselines.size) await store.applyReconcileEntryUpdates([...baselines.values()]);
    await applyReconcileUpdatesInChunks(store, remaining);
  }, [prepared]);
}

const RECONCILE_UPDATE_CHUNK_SIZE = 500;

async function applyReconcileUpdatesInChunks(
  store: SyncLocalReconcileStore,
  updates: SyncReconcileEntryUpdate[],
): Promise<void> {
  for (let index = 0; index < updates.length; index += RECONCILE_UPDATE_CHUNK_SIZE) {
    await store.applyReconcileEntryUpdates(
      updates.slice(index, index + RECONCILE_UPDATE_CHUNK_SIZE),
    );
  }
}
