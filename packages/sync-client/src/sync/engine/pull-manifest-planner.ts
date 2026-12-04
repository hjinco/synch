import { metadataContextFromPendingMutation } from "../state/mutation/metadata";
import type { DeviceFileSelection } from "./device-file-selection";
import type { SyncedEntryMetadata } from "../content/content";
import type { SyncVaultAccess, SyncVaultPathExclusions } from "../vault/ports";
import {
  type ConflictFileWriter,
  getAvailableConflictCopyPath,
} from "../core/conflict-file";
import { decryptSyncMetadata } from "../crypto/crypto";
import type { RemoteEntryState } from "../remote/changes";
import type {
  SyncEntryRow,
} from "../store/store";
import type {
  SyncEntryStore,
  SyncMutationStore,
  SyncRemoteEntryStore,
} from "../store/ports";
import {
  type AdoptedLocalEntry,
  isDeferredByCursorThreshold,
  type PlannedEntryState,
  type PullConflictEvent,
  type PullEntryStateManifestItem,
  type PullRollbackEvent,
} from "./pull-entry-state-internal";

type ValidatedManifestItem = PullEntryStateManifestItem & (
  | { kind: "live"; metadata: SyncedEntryMetadata & { hash: string } }
  | { kind: "deleted"; metadata: SyncedEntryMetadata & { hash: null } }
);

interface PullManifestPlannerDeps {
  getRemoteVaultKey: () => Uint8Array;
  vaultAdapter: ConflictFileWriter & SyncVaultPathExclusions & Pick<SyncVaultAccess, "areSameFilePaths">;
  onRollbackDetected?: (event: PullRollbackEvent) => void;
  shouldUseLatestRemoteVersion?: (path: string) => boolean;
  isDeviceFileExcluded?: (path: string) => boolean;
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
      selection?: Pick<DeviceFileSelection, "hasMovedFrom">;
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
      if (existing && existing.revision > 0 && item.state.revision < existing.revision) {
        this.deps.onRollbackDetected?.({
          entryId: item.state.entryId,
          path: item.metadata.path,
          localRevision: existing.revision,
          remoteRevision: item.state.revision,
        });
        continue;
      }
      if (!options.appliedEntryIds?.has(item.state.entryId)) skipped.push(item);
    }
    // Rejected entries retain their local paths. They must not count as moving
    // owners or reserve destinations while planning the accepted entries.
    const latestManagedEntryByPath = this.findLatestManagedEntryByPath(validatedManifest);
    const existingById = new Map<string, SyncEntryRow | null>();
    const activeManifest: ValidatedManifestItem[] = [];
    const superseded: PullEntryStateManifestItem[] = [];
    for (const item of validatedManifest) {
      if (options.appliedEntryIds?.has(item.state.entryId)) continue;
      const winnerEntryId = latestManagedEntryByPath.get(item.metadata.path);
      if (winnerEntryId && winnerEntryId !== item.state.entryId) {
        const existing = await store.getEntryById(item.state.entryId);
        if (
          existing &&
          existing.revision > 0 &&
          item.state.revision < existing.revision
        ) {
          this.deps.onRollbackDetected?.({
            entryId: item.state.entryId,
            path: item.metadata.path,
            localRevision: existing.revision,
            remoteRevision: item.state.revision,
          });
          continue;
        }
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
            ? await this.findAdoptableLocalPathOwner(store, state, metadata, pathOwner, metadata.hash)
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

    const deferredCursorThreshold =
      deferredEntryIds.size > 0
        ? Math.min(
            ...activeManifest
              .filter((item) => deferredEntryIds.has(item.state.entryId))
              .map((item) => item.state.updatedSeq),
          )
        : null;
    const deltaEntryIds = new Set(
      activeManifest
        .filter((item) => !isDeferredByCursorThreshold(item, deferredCursorThreshold))
        .map((item) => item.state.entryId),
    );
    const reservedPaths = new Map<string, string>();
    const plans: PlannedEntryState[] = [];
    const deferred: PullEntryStateManifestItem[] = [];

    for (const item of activeManifest) {
      const { state, metadata, kind } = item;
      if (isDeferredByCursorThreshold(item, deferredCursorThreshold)) {
        deferred.push(item);
        continue;
      }

      let existing = existingById.get(state.entryId) ?? null;
      // A well-behaved server only ever hands out strictly increasing
      // revisions for a given entry - every legitimate mutation, delete, or
      // restore bumps it. The AEAD binds (entryId, revision, op, blobId), so
      // a stale-but-genuine ciphertext decrypts cleanly; nothing in the
      // crypto layer signals that it's *old*. A malicious or compromised
      // server can replay one verbatim and have it accepted as current
      // unless something checks recency here - so skip (not defer: this
      // isn't a legitimate item to retry later) rather than apply it.
      if (existing && existing.revision > 0 && state.revision < existing.revision) {
        this.deps.onRollbackDetected?.({
          entryId: state.entryId,
          path: metadata.path,
          localRevision: existing.revision,
          remoteRevision: state.revision,
        });
        continue;
      }

      // A remote rename out of an excluded tree must download into its new
      // location without reading, moving or deleting the excluded source.
      if (existing?.path && (this.deps.isDeviceFileExcluded?.(existing.path) ||
          await this.deps.vaultAdapter.isExcludedPath?.(existing.path))) {
        existing = null;
      }

      let finalPath: string | null = null;
      let hash: string | null = null;
      let pathConflict: PullConflictEvent | null = null;
      let adoptedLocalEntry: AdoptedLocalEntry | null = null;
      let vaultMove: PlannedEntryState["vaultMove"] = null;
      let supersededPathOwner: SyncEntryRow | null = null;

      if (kind === "live") {
        hash = metadata.hash;

        const duplicateEntryId = reservedPaths.get(metadata.path);
        const pathOwner = await store.getEntryByPath(metadata.path);
        adoptedLocalEntry = pathOwner
          ? await this.findAdoptableLocalPathOwner(store, state, metadata, pathOwner, hash)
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
            finalPath = metadata.path;
          } else {
            pathConflict = await this.createPathCollisionEvent(
              state.entryId,
              metadata.path,
              reservedPaths,
            );
            finalPath = pathConflict.conflictPath;
          }
        } else {
          finalPath = metadata.path;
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
        hash,
        pathConflict,
        supersededPathOwner,
      });
    }

    return { plans, deferred, superseded, skipped };
  }

  private findLatestManagedEntryByPath(
    manifest: PullEntryStateManifestItem[],
  ): Map<string, string> {
    const latest = new Map<string, PullEntryStateManifestItem>();
    for (const item of manifest) {
      const path = item.metadata.path;
      // Tombstones are scoped to their entry id. They must not defeat a live
      // state for another entry that now owns the same managed config path.
      if (item.state.deleted || !this.deps.shouldUseLatestRemoteVersion?.(path)) {
        continue;
      }

      const current = latest.get(path);
      if (
        !current ||
        item.state.updatedSeq > current.state.updatedSeq ||
        (item.state.updatedSeq === current.state.updatedSeq &&
          item.state.entryId > current.state.entryId)
      ) {
        latest.set(path, item);
      }
    }

    return new Map(
      [...latest].map(([path, item]) => [path, item.state.entryId]),
    );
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
    remoteHash: string,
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
      hashMatches: pendingMetadata.hash === remoteHash && pathOwner.hash === remoteHash,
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

    const event = {
      entryId,
      op: "upsert" as const,
      reason: "remote_path_collision" as const,
      originalPath: path,
      conflictPath,
    };
    return event;
  }
}

export interface PullManifestStore
  extends Pick<SyncEntryStore, "getEntryById" | "getEntryByPath">,
    Pick<SyncMutationStore, "getDirtyEntryMutation">,
    Pick<SyncRemoteEntryStore, "getRemoteStateById"> {}

export function validateManifestItem(item: PullEntryStateManifestItem): ValidatedManifestItem {
  const { state, metadata } = item;
  if (!state.deleted) {
    if (!state.blobId) {
      throw new Error(`Entry state ${state.entryId}@${state.revision} is missing a blob.`);
    }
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
