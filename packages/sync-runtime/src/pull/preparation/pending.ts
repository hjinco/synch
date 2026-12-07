import { runPlan, wasmRuntime } from "../../wasm/runtime";
import { choice, list } from "../../wasm/values";
import { getAvailableConflictCopyPath } from "../../conflict/conflict-file";
import type { ContentReservation } from "../../content/content-runtime";
import { decryptSyncMetadata } from "../../crypto/crypto";
import { metadataContextFromPendingMutation } from "../../crypto/mutation-metadata";
import type { PendingMutationRow } from "../../store/records";
import type { PullEntryStateApplierDeps, PullEntryStateStore } from "../contracts";
import type { ContentPlan, PlannedEntryState, PreparedConflictCopy, PreparedEntryBlob, PreparedPendingConflict } from "../types";
import { preparePendingTextMerge } from "./text-merge";

export class PullPendingMutationHandler {
  constructor(private readonly deps: Pick<PullEntryStateApplierDeps,
    "contentRuntime" | "getRemoteVaultKey" | "vaultAdapter" | "isDeviceFileExcluded" |
    "shouldUseLatestRemoteVersion" | "getConflictPolicy" | "now"
  >, private readonly reservedPaths: Set<string>) {}

  async prepareConflictingPendingMutations(
    store: PullEntryStateStore,
    plan: ContentPlan,
    remoteBlob: PreparedEntryBlob | null,
    reservation?: ContentReservation,
  ): Promise<PreparedPendingConflict[]> {
    const adoption = plan.adoptedLocalEntry;
    const primary = plan.pendingEntry?.dirty ?? (adoption ? null : await this.findPathMutation(store, plan));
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
    plan: ContentPlan,
    pending: PendingMutationRow,
    remoteBlob: PreparedEntryBlob | null,
    reservation?: ContentReservation,
  ): Promise<PreparedPendingConflict> {
    const metadata = await pendingMetadata(this.deps.getRemoteVaultKey(), pending);
    if (await this.useRemoteVersionForPath(metadata.path)) return { pending, merge: { kind: "remote" } };

    const entry = plan.pendingEntry;
    const attempts = list(runPlan("pendingAttempts", {
      pending: { entryId: pending.entryId, op: pending.op, path: metadata.path, hash: metadata.hash },
      incoming: {
        entryId: plan.state.entryId, deleted: plan.state.deleted, path: plan.metadata.path,
        finalPath: plan.finalPath, hash: plan.hash,
      },
      source: remoteBlob && entry?.dirty?.mutationId === pending.mutationId ? {
        localPath: entry.local?.path, baseBlobId: entry.base.blobId, baseHash: entry.base.hash,
      } : null,
    }));
    for (const attempt of attempts) {
      switch (choice(attempt, "accept-delete", "verify-file", "merge")) {
        case "accept-delete": return { pending, merge: { kind: "remote" } };
        case "verify-file": {
          const { vaultAdapter, contentRuntime } = this.deps;
          const { path, hash } = metadata;
          if (!await vaultAdapter.exists(path)) break;
          const diskHash = await contentRuntime.hashFile(
            path, await vaultAdapter.getFileSize(path), () => vaultAdapter.readBytes(path), reservation,
          );
          if (diskHash === hash) return { pending, merge: { kind: "already-present" } };
          break;
        }
        case "merge": {
          if (!entry || !remoteBlob) throw new Error("Missing pull merge source");
          const merge = await preparePendingTextMerge(this.deps, store, plan, pending, entry.base, remoteBlob, reservation);
          if (merge) return { pending, merge };
        }
      }
    }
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
      wasmRuntime().preserveConflictCopy(pending.op === "upsert", this.deps.getConflictPolicy?.() ?? "conflict-copy") &&
      (await this.deps.vaultAdapter.exists(path))
    ) {
      conflictBytes = await this.deps.contentRuntime.withReadBytes(
        await this.deps.vaultAdapter.getFileSize(path),
        async () => await this.deps.vaultAdapter.readBytes(path),
        async (bytes) => bytes,
        reservation,
      );
      conflictPath = await getAvailableConflictCopyPath(
        this.deps.vaultAdapter,
        path,
        this.deps.now,
        this.reservedPaths,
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

  private async findPathMutation(
    store: PullEntryStateStore,
    plan: PlannedEntryState,
  ): Promise<PendingMutationRow | null> {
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

function pendingMetadata(key: Uint8Array, pending: PendingMutationRow) {
  return decryptSyncMetadata(key, pending.encryptedMetadata, metadataContextFromPendingMutation(pending));
}
