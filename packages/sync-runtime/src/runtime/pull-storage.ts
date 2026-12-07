import { LocalFilesChangedError } from "../errors";
import type { WriteRecovery } from "../recovery/journal";
import { commitTextMerge } from "../recovery/text-merge";
import { withSyncState, type SyncStateSnapshot } from "../state/concurrency/coordinator";
import {
  removeVaultPathIfExists, renameAliasedVaultPath, renameVaultPath, replaceVaultTextIfUnchanged,
  writeVaultBinary, writeVaultBytes,
} from "../vault/vault-writer";
import type { Application } from "../wasm/pull-ports";
import { diskHash, type PullPayload } from "./pull-content";
import type { SyncPullServiceDeps, SyncPullStore } from "./pull-deps";
import { capturePullStoreSnapshot } from "./pull-snapshot";

export async function applyPull(
  deps: SyncPullServiceDeps, store: SyncPullStore, recovery: WriteRecovery, watch: SyncStateSnapshot,
  payload: PullPayload, app: Application, check: () => void,
) {
  const { entryIds, dirtyEntryIds, paths } = app.locks;
  return withSyncState(store, { entryIds: [...entryIds, ...dirtyEntryIds], paths }, async () => {
    const changed = [];
    for (const [path, hash] of app.disk) {
      if (await diskHash(deps, path, payload.reservation) !== hash) changed.push(path);
    }
    if (changed.length) throw new LocalFilesChangedError(changed);
    const snapshot = await capturePullStoreSnapshot(store, app.locks);
    check();
    for (const { operation, path } of app.files) deps.onFileSyncStarted?.({ operation, path });
    const write = () => executeWrites(deps, store, recovery, payload, app.writes);
    let result;
    try {
      result = deps.eventGate ? await deps.eventGate.suppressPaths(app.suppress, write) : await write();
      for (const event of app.collisions) deps.onConflict?.(event);
      for (const event of app.files) deps.onFileSyncCompleted?.(event);
    } catch (error) {
      recovery.invalidate(store);
      try {
        for (const { operation, path } of app.files) deps.onFileSyncFailed?.({ operation, path, reason: "apply_failed" });
      } catch (notificationError) {
        throw Object.assign(new Error("Pull application and failure notification both failed"), {
          cause: error, notificationError,
        });
      } finally {
        await snapshot.restore();
      }
      throw error;
    }
    // Once committed, a failed journal cleanup must be replayed without undoing the store.
    try {
      for (const id of app.cleanup) await store.textMerges.remove(id);
      if (app.queued) deps.onLocalMutationQueued?.();
    } catch (error) {
      recovery.invalidate(store);
      throw error;
    }
    return result;
  }, watch);
}

async function executeWrites(
  deps: SyncPullServiceDeps, store: SyncPullStore, recovery: WriteRecovery,
  payload: PullPayload, writes: Application["writes"],
) {
  const vault = deps.vaultAdapter;
  const localPaths = new Map<string, string>();
  const { reservation } = payload;
  let deleted = 0;
  let copies = 0;
  for (const w of writes) {
    switch (w.kind) {
      case "conflict": {
        const path = w.event.conflictPath;
        if (path) {
          const bytes = payload.copies.get(path);
          if (!bytes) throw new Error("Missing conflict copy");
          await writeVaultBinary(vault, path, bytes);
        }
        await store.clearDirtyEntryByMutationId(w.mutationId);
        deps.onConflict?.(w.event);
        break;
      }
      case "skip": {
        const local = await store.getLocalStateById(w.row.entryId);
        if (local?.path && await vault.isExcludedPath?.(local.path)) await store.clearLocalState(w.row.entryId);
        await store.applyRemoteState(w.row);
        break;
      }
      case "supersede": {
        const pending = await store.getDirtyEntryMutation(w.entryId);
        if (pending) await store.clearDirtyEntryByMutationId(pending.mutationId);
        await store.clearLocalState(w.entryId);
        const remote = w.incoming ?? await store.getRemoteStateById(w.entryId);
        if (remote) await store.applyRemoteState({ ...remote, path: remote.deleted ? remote.path : null });
        break;
      }
      case "remove":
        if (await removeVaultPathIfExists(vault, w.path)) deleted++;
        break;
      case "adopt":
        if (w.mutationId) await store.clearDirtyEntryByMutationId(w.mutationId);
        await store.deleteEntry(w.entryId);
        break;
      case "release":
        await store.upsertEntry(w.row);
        break;
      case "move":
        if (w.alias) localPaths.set(w.entryId, await renameAliasedVaultPath(vault, w.from, w.to));
        else await renameVaultPath(vault, w.from, w.to);
        break;
      case "verify": {
        const { plan } = payload.blob(w.entryId);
        if (await diskHash(deps, plan.finalPath, reservation) !== plan.hash) throw new LocalFilesChangedError([plan.finalPath]);
        break;
      }
      case "journal": {
        const blob = payload.blob(w.entryId);
        await recovery.downloads.install(store, blob, w.expected, w.pending, reservation,
          blob.merge?.kind === "remote-text" ? blob.merge.sourceText : undefined, localPaths.get(w.entryId));
        break;
      }
      case "replace": {
        const { plan, transfer, bytes, merge } = payload.blob(w.entryId);
        if (!merge || merge.kind === "keep-source" || w.local !== (merge.kind === "local")) {
          throw new Error("Missing conditional pull write");
        }
        if (merge.kind === "local") await store.textMerges.put(merge.intent);
        const replacement = merge.kind === "local" ? merge.bytes : bytes;
        const installed = await transfer.run("write", () =>
          replaceVaultTextIfUnchanged(vault, plan.finalPath, merge.sourceText, replacement), written => written);
        if (!installed) {
          if (merge.kind === "local") await store.textMerges.remove(w.entryId);
          throw new LocalFilesChangedError([plan.finalPath]);
        }
        if (merge.kind === "local") await store.textMerges.put({ ...merge.intent, installed: true });
        break;
      }
      case "install": {
        const { plan, transfer, bytes } = payload.blob(w.entryId);
        await transfer.run("write", () => writeVaultBytes(vault, plan.finalPath, bytes));
        break;
      }
      case "preserve": {
        const { merge } = payload.blob(w.entryId);
        if (merge?.kind !== "keep-source") throw new Error("Missing preserved merge");
        await store.textMerges.put(merge.intent);
        if (await recovery.merges.preserveMergeBesideSource(store, merge.intent, merge.merged, reservation)) copies++;
        break;
      }
      case "commitMerge": {
        const { merge } = payload.blob(w.entryId);
        if (merge?.kind !== "local") throw new Error("Missing local merge");
        await commitTextMerge(store, merge.intent);
        break;
      }
      case "upsert":
        await store.upsertEntry(w.row, localPaths.get(w.row.entryId));
        break;
      case "clear":
        await store.clearDirtyEntryByMutationId(w.mutationId);
        break;
      default:
        throw new Error(`Unknown pull write ${String(w satisfies never)}`);
    }
  }
  return { deleted, copies };
}
