import type { ContentReservation } from "../../content/content-runtime";
import { WriteRecovery } from "../../recovery/journal";
import { commitTextMerge } from "../../recovery/text-merge";
import { LocalFilesChangedError } from "../../state/concurrency/local-files-changed";
import {
  removeVaultPathIfExists,
  renameAliasedVaultPath,
  renameVaultPath,
  replaceVaultTextIfUnchanged,
  writeVaultBytes,
} from "../../vault/vault-writer";
import type { PullEntryStateApplierDeps, PullEntryStateStore } from "../contracts";
import type { PreparedManifestApplication } from "../planning/groups";
import { PullLocalFileSnapshots } from "../preparation/local-files";
import { PullPendingMutationHandler } from "../preparation/pending";
import { uniqueSyncPaths, type PlannedEntryState, type PullEntryStateManifestItem } from "../types";
import { capturePullStoreSnapshot } from "./store-snapshot";

export class ApplyGroup {
  constructor(
    private readonly deps: Pick<PullEntryStateApplierDeps,
      "vaultAdapter" | "eventGate" | "onFileSyncStarted" | "onFileSyncFailed" | "onFileSyncCompleted" | "onConflict" | "onLocalMutationQueued">,
    private readonly writeRecovery: WriteRecovery,
    private readonly localFiles: Pick<PullLocalFileSnapshots, "capture">,
    private readonly pendingMutations: Pick<PullPendingMutationHandler, "applyPreparedPendingConflict">,
  ) {}

  private async applySkippedRemoteStates(
    store: PullEntryStateStore,
    skipped: PullEntryStateManifestItem[],
  ): Promise<void> {
    for (const plan of skipped) {
      const local = await store.getLocalStateById(plan.state.entryId);
      if (local?.path && await this.deps.vaultAdapter.isExcludedPath?.(local.path)) {
        await store.clearLocalState(plan.state.entryId);
      }
      await store.applyRemoteState({
        entryId: plan.state.entryId,
        path: plan.metadata.path,
        revision: plan.state.revision,
        blobId: plan.state.deleted ? null : plan.state.blobId,
        hash: plan.metadata.hash,
        deleted: plan.state.deleted,
        updatedAt: plan.state.updatedAt,
      });
    }
  }

  async applyPreparedManifest(
    store: PullEntryStateStore,
    prepared: PreparedManifestApplication,
    reservation: ContentReservation,
    diskHashes: ReadonlyMap<string, string | null>,
    checkSelection?: () => void,
  ): Promise<{ filesDeleted: number; filesWritten: number; mergeCopies: number }> {
    const snapshot = await capturePullStoreSnapshot(store, prepared.targets);
    checkSelection?.();
    const fileEvents = prepared.plans.map((plan) => ({
      operation: plan.state.deleted ? "delete" as const : "upsert" as const,
      path: plan.finalPath ?? plan.metadata.path ?? "<unavailable>",
      revision: plan.state.revision,
    }));
    for (const event of fileEvents) {
      this.deps.onFileSyncStarted?.({
        operation: event.operation,
        path: event.path,
      });
    }

    const pathsToWrite = uniqueSyncPaths(prepared.writes.filter(({ action }) =>
      action.kind !== "already-present").map(({ path }) => path));
    const downloadJournals = new Set<string>();
    const sourceHashes = new Map(diskHashes);
    let filesDeleted: number;
    let mergeCopies = 0;
    try {
      filesDeleted = await this.runWithSuppressedPaths(
        [
          ...prepared.supersededPathsToRemove,
          ...prepared.pathsToRemove,
          ...prepared.plans.flatMap((plan) => [plan.vaultMove?.from, plan.vaultMove?.to]),
          ...pathsToWrite,
        ],
        async () => {
          let removedTotal = 0;
          // Materialize local conflict copies before releasing their owner's
          // path or dirty record, including when the process exits mid-apply.
          for (const conflict of prepared.conflictCopies) {
            await this.pendingMutations.applyPreparedPendingConflict(store, conflict);
          }
          await this.applySkippedRemoteStates(store, prepared.skipped);
          await this.applySupersededRemoteEntries(store, prepared);
          for (const path of prepared.supersededPathsToRemove) {
            if (await removeVaultPathIfExists(this.deps.vaultAdapter, path)) {
              removedTotal += 1;
            }
            sourceHashes.set(path, null);
          }
          await this.applyAdoptedLocalEntries(store, prepared.plans);
          await this.clearChangingStorePaths(store, prepared.plans);

          const localPaths = new Map<PlannedEntryState, string>();
          for (const plan of prepared.plans) {
            if (plan.vaultMove) {
              const { kind, from, to } = plan.vaultMove;
              if (kind === "alias") {
                localPaths.set(plan, await renameAliasedVaultPath(this.deps.vaultAdapter, from, to));
              } else {
                await renameVaultPath(this.deps.vaultAdapter, from, to);
              }
              sourceHashes.set(plan.vaultMove.to, sourceHashes.get(plan.vaultMove.from) ?? null);
              sourceHashes.set(plan.vaultMove.from, null);
            }
          }

          for (const path of prepared.pathsToRemove) {
            if (await removeVaultPathIfExists(this.deps.vaultAdapter, path)) {
              removedTotal += 1;
            }
            sourceHashes.set(path, null);
          }

          for (const { path, blob, action } of prepared.writes) {
            const { plan, bytes, transfer } = blob;
            switch (action.kind) {
              case "already-present": {
                const current = await this.localFiles.capture([path], reservation);
                if (current.get(path) !== plan.hash) throw new LocalFilesChangedError([path]);
                break;
              }
              case "journal":
                await this.writeRecovery.downloads.install(
                  store, blob, sourceHashes.get(path) ?? null, action.pendingMutationId,
                  reservation, action.sourceText, localPaths.get(plan),
                );
                downloadJournals.add(plan.state.entryId);
                break;
              case "local":
              case "remote-text": {
                if (action.kind === "local") await store.textMerges.put(action.intent);
                const replacement = action.kind === "local" ? action.bytes : bytes;
                const installed = await transfer.run("write", () =>
                  replaceVaultTextIfUnchanged(this.deps.vaultAdapter, path, action.sourceText, replacement),
                  (written) => written);
                if (!installed) {
                  if (action.kind === "local") await store.textMerges.remove(plan.state.entryId);
                  throw new LocalFilesChangedError([path]);
                }
                if (action.kind === "local") await store.textMerges.put({ ...action.intent, installed: true });
                break;
              }
              case "write":
                await transfer.run("write", () => writeVaultBytes(this.deps.vaultAdapter, path, bytes));
                break;
            }
          }

          for (const plan of prepared.plans) {
            const merge = prepared.localMerges.get(plan);
            if (merge?.kind === "keep-source") {
              await store.textMerges.put(merge.intent);
              if (await this.writeRecovery.merges.preserveMergeBesideSource(store, merge.intent, merge.merged, reservation)) {
                mergeCopies++;
              }
              continue;
            }
            if (merge?.kind === "local") {
              await commitTextMerge(store, merge.intent);
              continue;
            }
            // Store the remote spelling and the filesystem's local spelling
            // together if a shared parent directory could not be renamed.
            await store.upsertEntry({
              entryId: plan.state.entryId,
              path: plan.state.deleted ? plan.metadata.path : plan.finalPath,
              revision: plan.state.revision,
              blobId: plan.state.deleted ? null : plan.state.blobId,
              hash: plan.hash,
              deleted: plan.state.deleted,
              updatedAt: plan.state.updatedAt,
              localMtime: this.localMtimeForAppliedPlan(plan),
              localSize: this.localSizeForAppliedPlan(plan),
            }, localPaths.get(plan));
          }
          for (const mutationId of prepared.pendingToClear) {
            await store.clearDirtyEntryByMutationId(mutationId);
          }
          return removedTotal;
        },
      );

      for (const plan of prepared.plans) {
        if (plan.pathConflict) this.deps.onConflict?.(plan.pathConflict);
      }
      for (const event of fileEvents) {
        this.deps.onFileSyncCompleted?.(event);
      }
    } catch (error) {
      this.writeRecovery.invalidate(store);
      for (const event of fileEvents) {
        this.deps.onFileSyncFailed?.({
          operation: event.operation,
          path: event.path,
          reason: "apply_failed",
        });
      }
      await snapshot.restore();
      throw error;
    }
    try {
      for (const entryId of downloadJournals) await store.textMerges.remove(entryId);
      for (const { intent } of prepared.localMerges.values()) await store.textMerges.remove(intent.entryId);
      if (prepared.localMerges.size) this.deps.onLocalMutationQueued?.();
    } catch (error) {
      this.writeRecovery.invalidate(store);
      throw error;
    }
    return { filesDeleted, filesWritten: pathsToWrite.length, mergeCopies };
  }

  private localMtimeForAppliedPlan(plan: PlannedEntryState): number | null {
    if (!plan.skipVaultWrite) {
      return null;
    }

    return (
      plan.adoptedLocalEntry?.entry.localMtime ??
      plan.existing?.localMtime ??
      null
    );
  }

  private localSizeForAppliedPlan(plan: PlannedEntryState): number | null {
    if (!plan.skipVaultWrite) {
      return null;
    }

    return (
      plan.adoptedLocalEntry?.entry.localSize ??
      plan.existing?.localSize ??
      null
    );
  }

  private async applyAdoptedLocalEntries(
    store: PullEntryStateStore,
    plans: PlannedEntryState[],
  ): Promise<void> {
    const adoptedEntryIds = new Set<string>();

    for (const plan of plans) {
      const adoption = plan.adoptedLocalEntry;
      if (!adoption || adoptedEntryIds.has(adoption.entry.entryId)) {
        continue;
      }

      if (adoption.hashMatches) {
        await store.clearDirtyEntryByMutationId(adoption.pending.mutationId);
      }
      await store.deleteEntry(adoption.entry.entryId);
      adoptedEntryIds.add(adoption.entry.entryId);
    }
  }

  private async applySupersededRemoteEntries(
    store: PullEntryStateStore,
    prepared: PreparedManifestApplication,
  ): Promise<void> {
    const incomingByEntryId = new Map(
      prepared.superseded.map((entry) => [entry.state.entryId, entry]),
    );
    const entryIds = new Set(incomingByEntryId.keys());
    for (const plan of prepared.plans) {
      if (plan.supersededPathOwner) {
        entryIds.add(plan.supersededPathOwner.entryId);
      }
    }

    for (const entryId of entryIds) {
      const pending = await store.getDirtyEntryMutation(entryId);
      if (pending) {
        await store.clearDirtyEntryByMutationId(pending.mutationId);
      }
      await store.clearLocalState(entryId);

      const incoming = incomingByEntryId.get(entryId);
      if (incoming) {
        await store.applyRemoteState({
          entryId,
          path: incoming.state.deleted ? incoming.metadata.path : null,
          revision: incoming.state.revision,
          blobId: incoming.state.deleted ? null : incoming.state.blobId,
          hash: incoming.state.deleted ? null : incoming.metadata.hash,
          deleted: incoming.state.deleted,
          updatedAt: incoming.state.updatedAt,
        });
        continue;
      }

      const remote = await store.getRemoteStateById(entryId);
      if (remote) {
        await store.applyRemoteState({ ...remote, path: remote.deleted ? remote.path : null });
      }
    }
  }

  private async clearChangingStorePaths(
    store: PullEntryStateStore,
    plans: PlannedEntryState[],
  ): Promise<void> {
    for (const plan of plans) {
      if (!plan.existing?.path || plan.existing.path === plan.finalPath) {
        continue;
      }

      await store.upsertEntry({
        ...plan.existing,
        path: null,
        localMtime: null,
        localSize: null,
      });
    }
  }

  private async runWithSuppressedPaths<T>(
    paths: ReadonlyArray<string | null | undefined>,
    action: () => Promise<T>,
  ): Promise<T> {
    if (!this.deps.eventGate) {
      return await action();
    }

    return await this.deps.eventGate.suppressPaths(uniqueSyncPaths(paths), action);
  }
}
