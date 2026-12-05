import type { ReconcileAction } from "@synch/sync-engine";
import type { SyncCryptoContext } from "../../crypto/crypto";
import { buildLocalFileUpsert, buildLocalMutation } from "../../state/mutation/build";
import { pathForLocalEdit } from "../mutations/path";
import type { ScanPolicy, VaultScan } from "./scan";
import { syncStateCoordinator, syncStateKeys, type SyncStateSnapshot } from "../../state/concurrency/coordinator";
import type { SyncReconcileEntryUpdate } from "../../store/records";
import type { SyncLocalEntryStore, SyncReconcileStore } from "../../store/ports";

export type SyncLocalReconcileStore = SyncReconcileStore & Pick<SyncLocalEntryStore, "clearLocalState">;

export async function applyScan(
  deps: Pick<ScanPolicy, "scanner"> & { getRemoteVaultKey(): Uint8Array },
  store: SyncLocalReconcileStore,
  metadataCrypto: Pick<SyncCryptoContext, "encryptMetadata">,
  scan: VaultScan,
  actions: readonly ReconcileAction[],
  prepared: SyncStateSnapshot,
  checkSelection?: () => void,
) {
  const { files, localByPath, pendingDeletes, cleanupUpdates: updates, canceledDeletes } = scan;
  let filesQueuedForUpsert = 0;
  const queuedDeletes: string[] = [];
  for (const action of actions) {
    switch (action.kind) {
      case "refresh":
        updates.push({ entryId: action.local.entryId, local: action.local });
        break;
      case "forget":
        updates.push({ entryId: action.entryId, clearDirty: true, deleteEntry: true });
        break;
      case "delete": {
        const { local, mutation } = action.deletion;
        updates.push({
          entryId: local.entryId, local,
          dirty: await buildLocalMutation({ ...mutation, metadataCrypto }),
        });
        queuedDeletes.push(mutation.path);
        break;
      }
      case "upsert": {
        const { path, previous, base, hash, requireBaseBlob } = action;
        const tracked = localByPath.get(path);
        const existing = tracked?.local ?? pendingDeletes.get(path);
        updates.push(await buildLocalFileUpsert({
          metadataCrypto,
          path: await pathForLocalEdit({
            path, localPath: existing?.path, remotePath: base?.path, vault: deps.scanner,
            getPending: () => tracked?.dirty ?? null, getRemoteVaultKey: () => deps.getRemoteVaultKey(),
          }),
          entryId: previous?.entryId ?? base?.entryId ?? crypto.randomUUID(),
          base, previousLocal: previous, hash, requireBaseBlob,
        }, path, files.get(path)!));
        filesQueuedForUpsert += 1;
        break;
      }
      default:
        action satisfies never;
    }
  }

  await persistScan(store, scan, prepared, checkSelection);

  for (const update of updates) {
    if (update.dirty) canceledDeletes.delete(update.entryId);
  }
  return { filesQueuedForUpsert, queuedDeletes };
}

async function persistScan(
  store: SyncLocalReconcileStore,
  { snapshot, cleanupUpdates: updates, baselines, excludedEntryIds }: VaultScan,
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
