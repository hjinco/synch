import { getAvailableConflictCopyPath } from "../../conflict/conflict-file";
import { comparePendingChange, needsConflictCopy, pendingPaths } from "../../conflict/resolution";
import type { ContentReservation, SyncContentRuntime } from "../../content/content-runtime";
import { decryptSyncMetadata } from "../../crypto/crypto";
import { metadataContextFromPendingMutation } from "../../crypto/mutation-metadata";
import type { PendingMutationRow } from "../../store/records";
import { writeVaultBinary } from "../../vault/vault-writer";
import type { PullEntryStateApplierDeps, PullEntryStateStore, PullEntryStateVaultAdapter } from "../contracts";
import type { PlannedEntryState, PreparedConflictCopy, PreparedEntryBlob, PreparedPendingConflict } from "../types";
import { preparePendingTextMerge } from "./text-merge";

export class PullPendingMutationHandler {
  private readonly contentRuntime: SyncContentRuntime;

  constructor(private readonly deps: Pick<PullEntryStateApplierDeps,
    "contentRuntime" | "getRemoteVaultKey" | "vaultAdapter" | "isDeviceFileExcluded" |
    "shouldUseLatestRemoteVersion" | "getConflictPolicy" | "now" | "onConflict"
  >) {
    this.contentRuntime = deps.contentRuntime;
  }

  async prepareConflictingPendingMutations(
    store: PullEntryStateStore,
    plan: PlannedEntryState,
    remoteBlob: PreparedEntryBlob | null,
    reservation?: ContentReservation,
  ): Promise<PreparedPendingConflict[]> {
    const adoption = plan.adoptedLocalEntry;
    const primary = adoption
      ? await store.getDirtyEntryMutation(plan.state.entryId)
      : await this.findConflictingPendingMutation(store, plan);
    const owner = plan.supersededPathOwner;
    const displaced = owner && owner.entryId !== primary?.entryId
      ? await store.getDirtyEntryMutation(owner.entryId) : null;
    const conflicts: PreparedPendingConflict[] = [];
    for (const pending of [primary, displaced, adoption?.hashMatches ? null : adoption?.pending]) {
      if (pending) conflicts.push(await this.preparePendingConflict(store, plan, pending, remoteBlob, reservation));
    }
    return conflicts;
  }

  private async preparePendingConflict(
    store: PullEntryStateStore,
    plan: PlannedEntryState,
    pending: PendingMutationRow,
    remoteBlob: PreparedEntryBlob | null,
    reservation?: ContentReservation,
  ): Promise<PreparedPendingConflict> {
    const metadata = await decryptSyncMetadata(
      this.deps.getRemoteVaultKey(),
      pending.encryptedMetadata,
      metadataContextFromPendingMutation(pending),
    );
    const useRemote = await this.useRemoteVersionForPath(metadata.path);
    if (
      useRemote || await isSameEntryPendingMutationAlreadyRemote(
        pending,
        metadata,
        plan,
        this.deps.vaultAdapter,
        this.contentRuntime,
        reservation,
      )
    ) {
      return {
        pending,
        event: null,
        conflictBytes: null,
        merge: { kind: !useRemote && pending.op === "upsert" ? "already-present" : "remote" },
      };
    }

    const entryState = await store.getEntryStateById(pending.entryId);
    const merge = await preparePendingTextMerge(
      this.deps, store,
      plan,
      entryState,
      remoteBlob,
      reservation,
    );
    if (merge) {
      return {
        pending,
        event: null,
        conflictBytes: null,
        merge,
      };
    }

    return { merge: null, ...await this.prepareConflictCopy(pending, metadata.path, reservation) };
  }

  async prepareSupersededConflict(
    pending: PendingMutationRow,
    reservation: ContentReservation,
  ): Promise<PreparedConflictCopy | null> {
    const { path } = await decryptSyncMetadata(
      this.deps.getRemoteVaultKey(), pending.encryptedMetadata, metadataContextFromPendingMutation(pending),
    );
    if (await this.useRemoteVersionForPath(path)) return null;
    return await this.prepareConflictCopy(pending, path, reservation);
  }

  private async useRemoteVersionForPath(path: string): Promise<boolean> {
    return !!(this.deps.isDeviceFileExcluded?.(path) || this.deps.shouldUseLatestRemoteVersion?.(path) ||
      await this.deps.vaultAdapter.isExcludedPath?.(path));
  }

  private async prepareConflictCopy(
    pending: PendingMutationRow,
    path: string,
    reservation?: ContentReservation,
  ): Promise<PreparedConflictCopy> {
    let conflictPath: string | null = null;
    let conflictBytes: Uint8Array | null = null;
    // Only consult the fallback policy after attempting a clean text merge.
    // Path collisions and rollback protection are handled separately.
    if (
      needsConflictCopy(this.deps.getConflictPolicy?.(), pending.op) &&
      (await this.deps.vaultAdapter.exists(path))
    ) {
      conflictBytes = await this.contentRuntime.withReadBytes(
        await this.deps.vaultAdapter.getFileSize(path),
        async () => await this.deps.vaultAdapter.readBytes(path),
        async (bytes) => bytes,
        reservation,
      );
      conflictPath = await getAvailableConflictCopyPath(
        this.deps.vaultAdapter,
        path,
        this.deps.now,
      );
    }

    const event = {
      entryId: pending.entryId,
      op: pending.op,
      reason: "local_pending_mutation" as const,
      originalPath: path,
      conflictPath,
    };
    return {
      pending,
      event,
      conflictBytes,
    };
  }

  async applyPreparedPendingConflict(
    store: PullEntryStateStore,
    prepared: PreparedConflictCopy,
  ): Promise<void> {
    if (!prepared.event) {
      return;
    }

    if (prepared.event.conflictPath && prepared.conflictBytes) {
      await writeVaultBinary(
        this.deps.vaultAdapter,
        prepared.event.conflictPath,
        prepared.conflictBytes,
      );
    }

    await store.clearDirtyEntryByMutationId(prepared.pending.mutationId);
    this.deps.onConflict?.(prepared.event);
  }

  private async findConflictingPendingMutation(
    store: PullEntryStateStore,
    plan: PlannedEntryState,
  ): Promise<PendingMutationRow | null> {
    const entryMutation = await store.getDirtyEntryMutation(plan.state.entryId);
    if (entryMutation) {
      return entryMutation;
    }

    const candidatePaths = pendingPaths(plan.state.deleted, plan.finalPath, plan.existing?.path);
    if (candidatePaths.size === 0) {
      return null;
    }

    const remoteVaultKey = this.deps.getRemoteVaultKey();
    for (const pending of await store.listDirtyEntries()) {
      const metadata = await decryptSyncMetadata(
        remoteVaultKey,
        pending.encryptedMetadata,
        metadataContextFromPendingMutation(pending),
      );
      if (candidatePaths.has(metadata.path)) {
        return pending;
      }
    }

    return null;
  }
}

async function isSameEntryPendingMutationAlreadyRemote(
  pending: PendingMutationRow,
  metadata: { path: string; hash: string | null },
  plan: PlannedEntryState,
  vaultAdapter: PullEntryStateVaultAdapter,
  contentRuntime: SyncContentRuntime,
  reservation?: ContentReservation,
): Promise<boolean> {
  const comparison = comparePendingChange(pending, metadata, plan);
  if (comparison !== "verify-file") return comparison === "same-delete";

  if (!(await vaultAdapter.exists(metadata.path))) {
    return false;
  }

  return (
    await contentRuntime.readAndHash(
      await vaultAdapter.getFileSize(metadata.path),
      async () => await vaultAdapter.readBytes(metadata.path),
      reservation,
    )
  ).hash === metadata.hash;
}
