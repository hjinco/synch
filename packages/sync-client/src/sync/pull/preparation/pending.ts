import type { SyncEngineContract } from "@synch/sync-engine";
import { getAvailableConflictCopyPath } from "../../conflict/conflict-file";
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
  >, private readonly engine: SyncEngineContract) {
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
    const metadata = await pendingMetadata(this.deps.getRemoteVaultKey(), pending);
    const useRemote = await this.useRemoteVersionForPath(metadata.path);
    if (
      useRemote || await isSameEntryPendingMutationAlreadyRemote(
        this.engine,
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
        merge: { kind: !useRemote && pending.op === "upsert" ? "already-present" : "remote" },
      };
    }

    const entryState = await store.getEntryStateById(pending.entryId);
    const merge = await preparePendingTextMerge(
      this.engine, this.deps, store,
      plan,
      entryState,
      remoteBlob,
      reservation,
    );
    if (merge) return { pending, merge };
    return this.prepareConflictCopy(pending, metadata.path, reservation);
  }

  async prepareSupersededConflict(
    pending: PendingMutationRow,
    reservation: ContentReservation,
  ): Promise<PreparedConflictCopy | null> {
    const { path } = await pendingMetadata(this.deps.getRemoteVaultKey(), pending);
    if (await this.useRemoteVersionForPath(path)) return null;
    return await this.prepareConflictCopy(pending, path, reservation);
  }

  private async useRemoteVersionForPath(path: string): Promise<boolean> {
    return !!(await this.deps.isDeviceFileExcluded?.(path) || this.deps.shouldUseLatestRemoteVersion?.(path) ||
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
      this.engine.planConflict({
        kind: "unmerged", op: pending.op, policy: this.deps.getConflictPolicy?.() ?? "conflict-copy",
      }) === "copy" &&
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
    return { pending, event, conflictBytes };
  }

  async applyPreparedPendingConflict(
    store: PullEntryStateStore,
    prepared: PreparedConflictCopy,
  ): Promise<void> {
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

    // A tombstone's historical path may now belong to a different entry.
    const candidatePaths = plan.state.deleted ? [plan.existing?.path] : [plan.finalPath, plan.existing?.path];
    if (!candidatePaths.some(Boolean)) return null;

    const remoteVaultKey = this.deps.getRemoteVaultKey();
    for (const pending of await store.listDirtyEntries()) {
      const metadata = await pendingMetadata(remoteVaultKey, pending);
      if (candidatePaths.includes(metadata.path)) {
        return pending;
      }
    }

    return null;
  }
}

async function isSameEntryPendingMutationAlreadyRemote(
  engine: SyncEngineContract,
  pending: PendingMutationRow,
  metadata: { path: string; hash: string | null },
  plan: PlannedEntryState,
  vaultAdapter: PullEntryStateVaultAdapter,
  contentRuntime: SyncContentRuntime,
  reservation?: ContentReservation,
): Promise<boolean> {
  const comparison = engine.planConflict({
    kind: "incoming",
    pending: { entryId: pending.entryId, op: pending.op, path: metadata.path, hash: metadata.hash },
    incoming: {
      entryId: plan.state.entryId, deleted: plan.state.deleted, path: plan.metadata.path,
      finalPath: plan.finalPath, hash: plan.hash,
    },
  });
  if (comparison !== "verify-file") return comparison === "accept";

  if (!(await vaultAdapter.exists(metadata.path))) {
    return false;
  }

  return (
    await contentRuntime.hashFile(
      metadata.path, await vaultAdapter.getFileSize(metadata.path),
      async () => await vaultAdapter.readBytes(metadata.path),
      reservation,
    )
  ) === metadata.hash;
}

function pendingMetadata(key: Uint8Array, pending: PendingMutationRow) {
  return decryptSyncMetadata(key, pending.encryptedMetadata, metadataContextFromPendingMutation(pending));
}
