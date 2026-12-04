import { type ConflictFileWriter, getAvailableConflictCopyPath } from "../../conflict/conflict-file";
import type { SyncedEntryMetadata } from "../../content/content";
import { decryptSyncMetadata } from "../../crypto/crypto";
import type { DeviceFileExclusion } from "../../rules/vault-path-policy";
import type { RemoteEntryState } from "../../remote/changes";
import { metadataContextFromPendingMutation } from "../../crypto/mutation-metadata";
import type { SyncEntryStore, SyncMutationStore, SyncRemoteEntryStore } from "../../store/ports";
import type { SyncEntryRow } from "../../store/records";
import type { SyncVaultAccess, SyncVaultPathExclusions } from "../../vault/ports";

import {
  type AdoptedLocalEntry,
  requireBlobId,
  type PlannedEntryState,
  type PullConflictEvent,
  type PullEntryStateManifestItem,
  type PullRollbackEvent,
} from "../types";
import { findLatestManagedEntryByPath } from "./ownership";

export interface PathSelection {
  hasMovedFrom(entryId: string, path: string): Promise<boolean>;
}

type ValidatedManifestItem = PullEntryStateManifestItem & (
  | { kind: "live"; metadata: SyncedEntryMetadata & { hash: string } }
  | { kind: "deleted"; metadata: SyncedEntryMetadata & { hash: null } }
);

interface PullManifestPlannerDeps {
  getRemoteVaultKey: () => Uint8Array;
  vaultAdapter: ConflictFileWriter & SyncVaultPathExclusions & Pick<SyncVaultAccess, "areSameFilePaths">;
  onRollbackDetected?: (event: PullRollbackEvent) => void;
  shouldUseLatestRemoteVersion?: (path: string) => boolean;
  isDeviceFileExcluded?: DeviceFileExclusion;
  shouldApplyRemotePath?: (path: string, deleted: boolean) => boolean;
  now?: () => number;
}

export class PullManifestPlanner {
  constructor(private readonly deps: PullManifestPlannerDeps) {}

  async planManifest(
    store: PullManifestStore,
    manifest: PullEntryStateManifestItem[],
    options: {
      deferExternalPathOwners: boolean;
      appliedEntryIds?: ReadonlySet<string>;
      selection?: PathSelection;
    },
  ): Promise<{
    plans: PlannedEntryState[];
    deferred: PullEntryStateManifestItem[];
    superseded: PullEntryStateManifestItem[];
    skipped: PullEntryStateManifestItem[];
  }> {
    const validatedManifest: ValidatedManifestItem[] = [];
    const skipped: PullEntryStateManifestItem[] = [];
    for (const input of manifest) {
      const item = validateManifestItem(input);
      if (this.deps.shouldApplyRemotePath?.(item.metadata.path, item.state.deleted) !== false &&
          !await this.deps.vaultAdapter.isExcludedPath?.(item.metadata.path)) {
        validatedManifest.push(item);
        continue;
      }

      const existing = await store.getEntryById(item.state.entryId);
      if (this.isRollback(item, existing)) continue;
      if (!options.appliedEntryIds?.has(item.state.entryId)) skipped.push(item);
    }
    // Rejected entries retain their local paths. They must not count as moving
    // owners or reserve destinations while planning the accepted entries.
    const latestManagedEntryByPath = findLatestManagedEntryByPath(this.deps.shouldUseLatestRemoteVersion, validatedManifest);
    const existingById = new Map<string, SyncEntryRow | null>();
    const activeManifest: ValidatedManifestItem[] = [];
    const superseded: PullEntryStateManifestItem[] = [];
    for (const item of validatedManifest) {
      if (options.appliedEntryIds?.has(item.state.entryId)) continue;
      const winnerEntryId = latestManagedEntryByPath.get(item.metadata.path);
      if (winnerEntryId && winnerEntryId !== item.state.entryId) {
        const existing = await store.getEntryById(item.state.entryId);
        if (this.isRollback(item, existing)) continue;
        superseded.push(item);
        continue;
      }
      // Recovery may include an already-applied owner only to choose the latest
      // entry for a path. Replaying it could discard that owner's pending edits.
      // It can still be superseded by a genuinely newer incoming entry above.
      if (item.contextOnly) continue;
      const { state, metadata } = item;
      const existing = await store.getEntryById(state.entryId);
      // A crash after committing a merge can replay its base revision before
      // the global cursor advances. The pending upload is already based on it.
      if (existing?.revision === state.revision) {
        const pending = await store.getDirtyEntryMutation(state.entryId);
        if (pending?.baseRevision === state.revision) {
          const remote = await store.getRemoteStateById(state.entryId);
          if (remote?.path === metadata.path && remote.hash === metadata.hash &&
              remote.blobId === state.blobId && remote.deleted === state.deleted) {
            skipped.push(item);
            continue;
          }
        }
      }

      existingById.set(state.entryId, existing);
      activeManifest.push(item);
    }

    const deferredEntryIds = new Set<string>();
    if (options.deferExternalPathOwners) {
      let changed = true;
      while (changed) {
        changed = false;
        const activeEntryIds = new Set(
          activeManifest
            .map((item) => item.state.entryId)
            .filter((entryId) => !deferredEntryIds.has(entryId)),
        );

        for (const { state, metadata, kind } of activeManifest) {
          if (deferredEntryIds.has(state.entryId) || kind === "deleted") {
            continue;
          }

          const pathOwner = await store.getEntryByPath(metadata.path);
          const adoptedLocalEntry = pathOwner
            ? await this.findAdoptableLocalPathOwner(store, state, metadata, pathOwner)
            : null;
          const externalPathOwner =
            pathOwner &&
            pathOwner.entryId !== state.entryId &&
            !activeEntryIds.has(pathOwner.entryId) &&
            !adoptedLocalEntry;
          if (
            externalPathOwner &&
            !await options.selection?.hasMovedFrom(pathOwner.entryId, metadata.path) &&
            !this.deps.shouldUseLatestRemoteVersion?.(metadata.path)
          ) {
            deferredEntryIds.add(state.entryId);
            changed = true;
          }
        }
      }
    }

    // Hold the entire suffix so a checkpoint cannot pass a deferred owner.
    let firstDeferred = Infinity;
    for (const { state } of activeManifest) {
      if (deferredEntryIds.has(state.entryId)) firstDeferred = Math.min(firstDeferred, state.updatedSeq);
    }
    const isDeferred = ({ state }: PullEntryStateManifestItem) =>
      deferredEntryIds.size > 0 && state.updatedSeq >= firstDeferred;
    const deltaEntryIds = new Set(activeManifest.filter((item) => !isDeferred(item)).map((item) => item.state.entryId));
    const deferred: PullEntryStateManifestItem[] = [];
    const reservedPaths = new Map<string, string>();
    const plans: PlannedEntryState[] = [];

    for (const item of activeManifest) {
      const { state, metadata, kind } = item;
      if (isDeferred(item)) {
        deferred.push(item);
        continue;
      }
      let existing = existingById.get(state.entryId) ?? null;
      if (this.isRollback(item, existing)) continue;

      // A remote rename out of an excluded tree must download into its new
      // location without reading, moving or deleting the excluded source.
      if (existing?.path && (await this.deps.isDeviceFileExcluded?.(existing.path) ||
          await this.deps.vaultAdapter.isExcludedPath?.(existing.path))) {
        existing = null;
      }

      let finalPath: string | null = null;
      let pathConflict: PullConflictEvent | null = null;
      let adoptedLocalEntry: AdoptedLocalEntry | null = null;
      let vaultMove: PlannedEntryState["vaultMove"] = null;
      let supersededPathOwner: SyncEntryRow | null = null;

      if (kind === "live") {
        finalPath = metadata.path;
        const duplicateEntryId = reservedPaths.get(metadata.path);
        const pathOwner = await store.getEntryByPath(metadata.path);
        adoptedLocalEntry = pathOwner
          ? await this.findAdoptableLocalPathOwner(store, state, metadata, pathOwner)
          : null;
        const externalPathOwner =
          pathOwner &&
          pathOwner.entryId !== state.entryId &&
          !deltaEntryIds.has(pathOwner.entryId) &&
          !adoptedLocalEntry;
        const ownerMovedAway = externalPathOwner && await options.selection?.hasMovedFrom(pathOwner.entryId, metadata.path);
        if (
          externalPathOwner && !ownerMovedAway &&
          options.deferExternalPathOwners &&
          !this.deps.shouldUseLatestRemoteVersion?.(metadata.path)
        ) {
          deferred.push(item);
          continue;
        }
        if (duplicateEntryId || externalPathOwner) {
          if ((!duplicateEntryId && ownerMovedAway) || this.deps.shouldUseLatestRemoteVersion?.(metadata.path)) {
            supersededPathOwner =
              pathOwner && pathOwner.entryId !== state.entryId ? pathOwner : null;
          } else {
            pathConflict = await this.createPathCollisionEvent(
              state.entryId,
              metadata.path,
              reservedPaths,
            );
            finalPath = pathConflict.conflictPath;
          }
        }

        if (!finalPath) {
          throw new Error(`Entry state ${state.entryId}@${state.revision} has no target path.`);
        }
        vaultMove = await this.planVaultMove(
          store,
          state.entryId,
          existing,
          finalPath,
          pathConflict,
          adoptedLocalEntry,
        );
        reservedPaths.set(finalPath, state.entryId);
      }

      plans.push({
        state,
        existing,
        adoptedLocalEntry,
        vaultMove,
        skipVaultWrite: false,
        metadata,
        finalPath,
        hash: metadata.hash,
        pathConflict,
        supersededPathOwner,
      });
    }

    return { plans, deferred, superseded, skipped };
  }

  // Authentication binds the revision but cannot prevent replay of older ciphertext.
  private isRollback({ state, metadata }: PullEntryStateManifestItem, existing: SyncEntryRow | null): boolean {
    const localRevision = existing?.revision ?? 0;
    if (!(localRevision > 0 && state.revision < localRevision)) return false;
    this.deps.onRollbackDetected?.({
      entryId: state.entryId,
      path: metadata.path,
      localRevision,
      remoteRevision: state.revision,
    });
    return true;
  }

  private async planVaultMove(
    store: PullManifestStore,
    entryId: string,
    existing: SyncEntryRow | null,
    finalPath: string,
    pathConflict: PullConflictEvent | null,
    adoptedLocalEntry: AdoptedLocalEntry | null,
  ): Promise<PlannedEntryState["vaultMove"]> {
    if (
      !existing ||
      existing.entryId !== entryId ||
      existing.deleted ||
      !existing.path ||
      existing.path === finalPath ||
      pathConflict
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
    reservedPaths: ReadonlyMap<string, string>,
  ): Promise<PullConflictEvent> {
    let conflictPath = await getAvailableConflictCopyPath(
      { exists: async (candidate) =>
        !!await this.deps.vaultAdapter.isExcludedPath?.(candidate) ||
        await this.deps.vaultAdapter.exists(candidate) },
      path,
      this.deps.now,
    );
    while (reservedPaths.has(conflictPath)) {
      conflictPath = await getAvailableConflictCopyPath(
        {
          exists: async (candidate) =>
            reservedPaths.has(candidate) || (await this.deps.vaultAdapter.exists(candidate)),
        },
        path,
        this.deps.now,
      );
    }

    return {
      entryId,
      op: "upsert",
      reason: "remote_path_collision",
      originalPath: path,
      conflictPath,
    };
  }
}

export interface PullManifestStore
  extends Pick<SyncEntryStore, "getEntryById" | "getEntryByPath">,
    Pick<SyncMutationStore, "getDirtyEntryMutation">,
    Pick<SyncRemoteEntryStore, "getRemoteStateById"> {}

export function validateManifestItem(item: PullEntryStateManifestItem): ValidatedManifestItem {
  const { state, metadata } = item;
  if (!state.deleted) {
    requireBlobId(state);
    if (!metadata.hash) {
      throw new Error(`Entry state ${state.entryId}@${state.revision} is missing a hash.`);
    }
    return { ...item, kind: "live", metadata: { ...metadata, hash: metadata.hash } };
  }

  if (metadata.hash !== null) {
    throw new Error(`Deleted entry state ${state.entryId}@${state.revision} has a hash.`);
  }
  return { ...item, kind: "deleted", metadata: { ...metadata, hash: null } };
}
