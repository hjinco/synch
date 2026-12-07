import { wasmRuntime } from "../../wasm/runtime";
import { choice, index } from "../../wasm/values";
import type { SyncedEntryMetadata } from "../../entries";
import { getAvailableConflictCopyPath } from "../../conflict/conflict-file";
import { decryptSyncMetadata } from "../../crypto/crypto";
import { metadataContextFromPendingMutation } from "../../crypto/mutation-metadata";
import type { SyncEntryRow } from "../../store/records";
import type { PullEntryStateApplierDeps, PullEntryStateStore, PullWindowOptions } from "../contracts";
import { validateManifestItem, type ValidatedManifestItem } from "./decode";
import {
  type AdoptedLocalEntry,
  type PlannedEntryState,
  type PullConflictEvent,
  type PullEntryStateManifestItem,
} from "../types";

type PullManifestStore = Pick<PullEntryStateStore,
  "getEntryById" | "getEntryByPath" | "getDirtyEntryMutation" | "getRemoteStateById"
>;

type PlanningOptions = Pick<PullWindowOptions, "finalWindow" | "selection"> & {
  appliedEntryIds: ReadonlySet<string>;
};

export interface StoredItem {
  item: ValidatedManifestItem;
  existing: SyncEntryRow | null;
}

export class PullManifestPlanner {
  constructor(private readonly deps: Pick<PullEntryStateApplierDeps,
    "getRemoteVaultKey" | "vaultAdapter" | "onRollbackDetected" |
    "shouldUseLatestRemoteVersion" | "isDeviceFileExcluded" | "shouldApplyRemotePath" | "now"
  >) {}

  async planManifest(
    store: PullManifestStore,
    manifest: PullEntryStateManifestItem[],
    options: PlanningOptions,
  ) {
    const items = manifest.map(validateManifestItem);
    const snapshot = [];
    for (const { state, metadata: { path }, contextOnly } of items) {
      const excluded = this.deps.shouldApplyRemotePath?.(path, state.deleted) === false ||
        !!await this.deps.vaultAdapter.isExcludedPath?.(path);
      snapshot.push({
        entryId: state.entryId, updatedSeq: state.updatedSeq, revision: state.revision, deleted: state.deleted,
        path, excluded, applied: options.appliedEntryIds.has(state.entryId), contextOnly: !!contextOnly,
        managedLive: !excluded && !state.deleted && !!this.deps.shouldUseLatestRemoteVersion?.(path),
      });
    }

    const { PullManifest } = wasmRuntime();
    const window = new PullManifest(JSON.stringify(snapshot));
    try {
      const skipped: StoredItem[] = [];
      const superseded: StoredItem[] = [];
      const active = [];
      for (const position of window.lookups()) {
        const item = items[index(position, items.length)];
        const existing = await store.getEntryById(item.state.entryId);
        const action = window.inspect(position, existing ? BigInt(existing.revision) : undefined);
        switch (action) {
          case "ignore": continue;
          case "rollback": this.reportRollback(item, existing); continue;
          case "supersede": superseded.push({ item, existing }); continue;
          case "skip": skipped.push({ item, existing }); continue;
          case "check-merge":
            if (await isCommittedMerge(store, item)) {
              skipped.push({ item, existing });
              continue;
            }
            break;
          case "inspect":
          case "no-target": break;
          default: throw new Error("Unknown manifest inspection");
        }
        active.push({ position, item, existing, lookup: action !== "no-target" && !item.state.deleted });
      }

      const candidates = [];
      for (const entry of active) {
        const { state, metadata } = entry.item;
        const owner = entry.lookup ? await store.getEntryByPath(metadata.path) : null;
        const pathOwner = owner?.entryId === state.entryId ? null : owner;
        const adopted = pathOwner ? await this.findAdoptableLocalPathOwner(store, metadata, pathOwner) : null;
        const ownerId = adopted ? null : pathOwner?.entryId ?? null;
        const moved = !!ownerId && !!await options.selection?.hasMovedFrom(ownerId, metadata.path);
        candidates.push({ ...entry, pathOwner, adopted, target: { index: entry.position, ownerId, moved } });
      }
      window.plan(JSON.stringify(candidates.map(entry => entry.target)), options.finalWindow);

      const deferred: PullEntryStateManifestItem[] = [];
      const reservedPaths = new Set<string>();
      const plans: PlannedEntryState[] = [];
      for (const [i, { item, existing, pathOwner, adopted }] of candidates.entries()) {
        const { state, metadata } = item;
        const decision = choice(window.destination(i, reservedPaths.has(metadata.path)),
          "apply", "defer", "rollback", "delete", "supersede", "conflict");
        if (decision === "defer") {
          deferred.push(item);
          continue;
        }
        if (decision === "rollback") {
          this.reportRollback(item, existing);
          continue;
        }
        // A rename out of an excluded tree must leave the old file alone.
        const excluded = existing?.path && (await this.deps.isDeviceFileExcluded?.(existing.path) ||
          await this.deps.vaultAdapter.isExcludedPath?.(existing.path));
        const source = excluded ? null : existing;
        const pathConflict = decision === "conflict"
          ? await this.createPathCollisionEvent(state.entryId, metadata.path, reservedPaths) : null;
        const finalPath = decision === "delete" ? null : pathConflict ? pathConflict.conflictPath : metadata.path;
        if (!state.deleted && !finalPath) throw new Error(`Entry state ${state.entryId}@${state.revision} has no target path.`);
        const vaultMove = finalPath && !pathConflict
          ? await this.planVaultMove(store, state.entryId, source, finalPath, adopted) : null;
        if (finalPath) reservedPaths.add(finalPath);
        plans.push({
          state, metadata, existing: source, hash: metadata.hash,
          finalPath, pathConflict, adoptedLocalEntry: adopted, vaultMove,
          supersededPathOwner: decision === "supersede" ? pathOwner : null,
        });
      }
      return { plans, deferred, superseded, skipped, reservedPaths };
    } finally {
      window.free();
    }
  }

  private reportRollback({ state, metadata }: ValidatedManifestItem, existing: SyncEntryRow | null) {
    if (!existing) throw new Error("Missing local revision for rollback");
    this.deps.onRollbackDetected?.({
      entryId: state.entryId, path: metadata.path, localRevision: existing.revision, remoteRevision: state.revision,
    });
  }

  private async planVaultMove(
    store: PullManifestStore,
    entryId: string,
    existing: SyncEntryRow | null,
    finalPath: string,
    adoptedLocalEntry: AdoptedLocalEntry | null,
  ): Promise<PlannedEntryState["vaultMove"]> {
    if (
      !existing ||
      existing.entryId !== entryId ||
      existing.deleted ||
      !existing.path ||
      existing.path === finalPath
    ) {
      return null;
    }

    const vault = this.deps.vaultAdapter;
    if (!await vault.exists(existing.path)) return null;
    if (await vault.exists(finalPath)) {
      return await vault.areSameFilePaths?.(existing.path, finalPath)
        ? { kind: "alias", from: existing.path, to: finalPath } : null;
    }
    if (adoptedLocalEntry || await store.getDirtyEntryMutation(entryId)) return null;

    return {
      kind: "rename",
      from: existing.path,
      to: finalPath,
    };
  }

  private async findAdoptableLocalPathOwner(
    store: PullManifestStore,
    metadata: SyncedEntryMetadata,
    pathOwner: SyncEntryRow,
  ): Promise<AdoptedLocalEntry | null> {
    if (
      pathOwner.revision !== 0 ||
      pathOwner.deleted ||
      pathOwner.path !== metadata.path
    ) {
      return null;
    }

    const pending = await store.getDirtyEntryMutation(pathOwner.entryId);
    if (!pending || pending.op !== "upsert") {
      return null;
    }

    const pendingMetadata = await decryptSyncMetadata(
      this.deps.getRemoteVaultKey(),
      pending.encryptedMetadata,
      metadataContextFromPendingMutation(pending),
    );
    if (pendingMetadata.path !== metadata.path || !pendingMetadata.hash) {
      return null;
    }

    return {
      entry: pathOwner,
      pending,
      hashMatches: pendingMetadata.hash === metadata.hash && pathOwner.hash === metadata.hash,
    };
  }

  private async createPathCollisionEvent(
    entryId: string,
    path: string,
    reservedPaths: Set<string>,
  ): Promise<PullConflictEvent> {
    const vault = this.deps.vaultAdapter;
    const conflictPath = await getAvailableConflictCopyPath({
      exists: async candidate => !!await vault.isExcludedPath?.(candidate) || await vault.exists(candidate),
    }, path, this.deps.now, reservedPaths);

    return {
      entryId,
      op: "upsert",
      reason: "remote_path_collision",
      originalPath: path,
      conflictPath,
    };
  }
}

// A crash after a merge can replay its base before the global cursor advances.
async function isCommittedMerge(store: PullManifestStore, { state, metadata }: ValidatedManifestItem) {
  const pending = await store.getDirtyEntryMutation(state.entryId);
  if (pending?.baseRevision !== state.revision) return false;
  const remote = await store.getRemoteStateById(state.entryId);
  return remote?.path === metadata.path && remote.hash === metadata.hash &&
    remote.blobId === state.blobId && remote.deleted === state.deleted;
}
