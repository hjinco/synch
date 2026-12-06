import { planPull } from "./plan";
import { selectManifest } from "./ownership";
import type { SyncedEntryMetadata } from "../../entries";
import type { PullCandidate } from "./types";
import { getAvailableConflictCopyPath } from "../../conflict/conflict-file";
import { decryptSyncMetadata } from "../../crypto/crypto";
import type { RemoteEntryState } from "../../remote/changes";
import { metadataContextFromPendingMutation } from "../../crypto/mutation-metadata";
import type { SyncEntryRow } from "../../store/records";
import type { PullEntryStateApplierDeps, PullEntryStateStore, PullWindowOptions } from "../contracts";
import { validateManifestItem, type ValidatedManifestItem } from "../manifest/decode";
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

interface Candidate {
  item: ValidatedManifestItem;
  existing: SyncEntryRow | null;
  pathOwner: SyncEntryRow | null;
  adopted: AdoptedLocalEntry | null;
  input: PullCandidate;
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
    const { active, skipped, superseded } = await this.collectManifest(store, manifest, options.appliedEntryIds);
    const candidates: Candidate[] = [];
    for (const { item, existing } of active) {
      candidates.push(await this.readTarget(store, item, existing, options.selection));
    }
    const actions = planPull({
      entries: candidates.map(candidate => candidate.input),
      finalWindow: options.finalWindow,
    });
    const deferred: PullEntryStateManifestItem[] = [];
    const reservedPaths = new Set<string>();
    const plans: PlannedEntryState[] = [];
    for (const [index, { item, existing, pathOwner, adopted }] of candidates.entries()) {
      const action = actions[index];
      if (action.decision === "defer") {
        deferred.push(item);
        continue;
      }
      if (this.isRollback(item, existing)) continue;
      const { state, metadata } = item;
      // A rename out of an excluded tree must leave the old file alone.
      const excluded = existing?.path && (await this.deps.isDeviceFileExcluded?.(existing.path) ||
        await this.deps.vaultAdapter.isExcludedPath?.(existing.path));
      const source = excluded ? null : existing;
      const plan = { state, metadata, existing: source, hash: metadata.hash, skipVaultWrite: false };
      if (item.kind === "deleted") {
        plans.push({
          ...plan, finalPath: null, pathConflict: null, adoptedLocalEntry: null,
          vaultMove: null, supersededPathOwner: null,
        });
        continue;
      }

      // A conflict copy allocated earlier in this window can reserve a previously free path.
      const decision = reservedPaths.has(metadata.path) ? action.ifReserved : action.decision;
      const pathConflict = decision === "conflict"
        ? await this.createPathCollisionEvent(state.entryId, metadata.path, reservedPaths) : null;
      const finalPath = pathConflict ? pathConflict.conflictPath : metadata.path;
      if (!finalPath) throw new Error(`Entry state ${state.entryId}@${state.revision} has no target path.`);
      const vaultMove = pathConflict ? null : await this.planVaultMove(store, state.entryId, source, finalPath, adopted);
      const supersededPathOwner = decision === "supersede" && pathOwner?.entryId !== state.entryId ? pathOwner : null;
      if (!pathConflict) reservedPaths.add(finalPath);
      plans.push({ ...plan, finalPath, pathConflict, adoptedLocalEntry: adopted, vaultMove, supersededPathOwner });
    }

    return { plans, deferred, superseded, skipped, reservedPaths };
  }

  private async collectManifest(
    store: PullManifestStore,
    manifest: PullEntryStateManifestItem[],
    applied: ReadonlySet<string>,
  ) {
    // Excluded entries retain their paths and cannot displace an accepted owner.
    const accepted: ValidatedManifestItem[] = [];
    const skipped: PullEntryStateManifestItem[] = [];
    for (const input of manifest) {
      const item = validateManifestItem(input);
      if (this.deps.shouldApplyRemotePath?.(item.metadata.path, item.state.deleted) !== false &&
          !await this.deps.vaultAdapter.isExcludedPath?.(item.metadata.path)) {
        accepted.push(item);
        continue;
      }
      const existing = await store.getEntryById(item.state.entryId);
      if (!this.isRollback(item, existing) && !applied.has(item.state.entryId)) skipped.push(item);
    }

    const decisions = selectManifest(accepted.map(({ state, metadata, kind, contextOnly }) => ({
      entryId: state.entryId, updatedSeq: state.updatedSeq, path: metadata.path,
      managedLive: kind === "live" && !!this.deps.shouldUseLatestRemoteVersion?.(metadata.path),
      applied: applied.has(state.entryId), contextOnly: !!contextOnly,
    })));
    const active: Array<{ item: ValidatedManifestItem; existing: SyncEntryRow | null }> = [];
    const superseded: PullEntryStateManifestItem[] = [];
    for (const [index, item] of accepted.entries()) {
      const decision = decisions[index];
      if (decision === "ignore") continue;
      const existing = await store.getEntryById(item.state.entryId);
      if (decision === "supersede") {
        if (!this.isRollback(item, existing)) superseded.push(item);
      } else if (existing?.revision === item.state.revision && await isCommittedMerge(store, item)) {
        skipped.push(item);
      } else {
        active.push({ item, existing });
      }
    }
    return { active, skipped, superseded };
  }

  private async readTarget(
    store: PullManifestStore,
    item: ValidatedManifestItem,
    existing: SyncEntryRow | null,
    selection: PlanningOptions["selection"],
  ): Promise<Candidate> {
    const { state, metadata } = item;
    const { entryId, updatedSeq } = state;
    if (item.kind === "deleted" || isOlderRevision(state, existing)) {
      return {
        item, existing, pathOwner: null, adopted: null,
        input: { entryId, updatedSeq, ownerId: null, moved: false, preferLatest: false },
      };
    }
    const path = metadata.path;
    const pathOwner = await store.getEntryByPath(path);
    const adopted = pathOwner ? await this.findAdoptableLocalPathOwner(store, state, metadata, pathOwner) : null;
    const ownerId = pathOwner && pathOwner.entryId !== entryId && !adopted ? pathOwner.entryId : null;
    return {
      item, existing, pathOwner, adopted,
      input: {
        entryId, updatedSeq, ownerId,
        moved: !!ownerId && !!await selection?.hasMovedFrom(ownerId, path),
        preferLatest: !!this.deps.shouldUseLatestRemoteVersion?.(path),
      },
    };
  }

  // Authentication binds the revision but cannot prevent replay of older ciphertext.
  private isRollback({ state, metadata }: PullEntryStateManifestItem, existing: SyncEntryRow | null): boolean {
    if (!existing || !isOlderRevision(state, existing)) return false;
    this.deps.onRollbackDetected?.({
      entryId: state.entryId,
      path: metadata.path,
      localRevision: existing.revision,
      remoteRevision: state.revision,
    });
    return true;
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
    state: RemoteEntryState,
    metadata: SyncedEntryMetadata,
    pathOwner: SyncEntryRow,
  ): Promise<AdoptedLocalEntry | null> {
    if (
      pathOwner.entryId === state.entryId ||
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

function isOlderRevision(state: RemoteEntryState, existing: SyncEntryRow | null): boolean {
  return !!existing && existing.revision > 0 && state.revision < existing.revision;
}

// A crash after a merge can replay its base before the global cursor advances.
async function isCommittedMerge(store: PullManifestStore, { state, metadata }: ValidatedManifestItem) {
  const pending = await store.getDirtyEntryMutation(state.entryId);
  if (pending?.baseRevision !== state.revision) return false;
  const remote = await store.getRemoteStateById(state.entryId);
  return remote?.path === metadata.path && remote.hash === metadata.hash &&
    remote.blobId === state.blobId && remote.deleted === state.deleted;
}
