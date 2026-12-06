import { isCurrentMutation } from "../store/mutation-version";
import type { SyncEngineContract } from "@synch/sync-engine";
import { hostTimers } from "@synch/sync-transport/platform";
import { createSyncCryptoContext } from "../crypto/crypto";
import type { FileSyncCallbacks } from "../diagnostics/file-transfer";
import type { SyncOperationProgress } from "../diagnostics/user-visible-status";
import { SyncWorkProgress } from "../diagnostics/work-progress";
import type { SyncTokenResponse } from "@synch/sync-transport/access";
import type { SyncRealtimeSession } from "../remote/realtime/protocol";
import { captureDeviceFileRulesVersion, DeviceFileRulesChangedError } from "../rules/device-file-rules-version";
import type { SyncVaultFile } from "../vault/ports";
import type { SyncCursorStore, SyncLocalEntryStore, SyncMutationStore, SyncStore } from "../store/ports";
import { PushOutcomes } from "./outcomes";
import { commitBatch } from "./commit/batch";
import { PushMutationCommitter } from "./commit/committer";
import { preparePushBatches } from "./preparation/batches";
import { PushMutationPreparer } from "./preparation/prepare";
import { unblockFileSizeBlockedMutations } from "./selection/blocked";
import { selectPending } from "./selection/pending";
import type { PushMutationDeps, PushMutationStore, PushPendingMutationsOptions, PushPendingMutationsResult } from "./types";
import { PushBlobRetryCache } from "../content-storage/retry-cache";

// CPU/task fan-out stays separate from the shared working memory budget and
// adaptive network concurrency. Prepared results retain their byte reservation.
const DEFAULT_PUSH_PREPARE_CONCURRENCY = 12;

export interface SyncPushServiceDeps extends FileSyncCallbacks, Pick<PushMutationDeps,
  "contentRuntime" | "diagnostics" | "fileReader" | "conflictFileWriter" | "blobClient" |
  "isDeviceFileExcluded" | "isExcludedAlias" | "onConflict" | "now"
> {
  engine: PushMutationDeps["engine"] & Pick<SyncEngineContract, "planPush" | "pushBatchSize" | "checkpoint">;
  getSyncToken: () => Promise<SyncTokenResponse>;
  getSyncStore: () => SyncPushStore | null;
  getRemoteVaultKey: () => Uint8Array;
  getDeviceFileRulesVersion?: () => number;
  deleteVerification?: {
    lookupFile: (path: string) => Promise<SyncVaultFile | null>;
    reconcile(): Promise<unknown>;
  };
  prepareConcurrency?: number;
  onProgress?: (progress: SyncOperationProgress) => Promise<void>;
  onBlockedSyncFilesChange?: () => void;
}

export interface SyncPushStore
  extends SyncCursorStore, Pick<SyncStore, "deferredFiles">, Pick<SyncLocalEntryStore, "getLocalStateByPath" | "listLocalStates">,
    Pick<
      SyncMutationStore,
      "listBlockedDirtyEntriesByReason" | "listDirtyEntries" | "updateDirtyEntry"
    >,
    PushMutationStore {}

export class SyncPushService {
  private readonly remotelyStagedBlobIds = new Set<string>();
  private readonly blobRetryCache: PushBlobRetryCache;

  constructor(private readonly deps: SyncPushServiceDeps) {
    this.blobRetryCache = new PushBlobRetryCache(deps.contentRuntime);
  }

  async pushPendingMutations(
    session: Pick<SyncRealtimeSession, "commitMutations" | "maxFileSizeBytes">,
    onProgress = this.deps.onProgress ?? (async (_progress: SyncOperationProgress) => {}),
    shouldYield: () => boolean = () => false,
    options: PushPendingMutationsOptions = {},
  ): Promise<PushPendingMutationsResult> {
    const store = this.deps.getSyncStore();
    if (!store) {
      throw new Error("Sync store is not initialized.");
    }

    const rules = captureDeviceFileRulesVersion(() => this.deps.getDeviceFileRulesVersion?.());
    const assertUploadAllowed = (path: string) => {
      rules.assertCurrent();
      if (this.deps.isDeviceFileExcluded?.(path)) {
        throw new DeviceFileRulesChangedError();
      }
    };
    const progress = new SyncWorkProgress("push");
    await onProgress(progress.snapshot());
    const token = await this.deps.getSyncToken();
    const startingCursor = await store.getCursor();
    const selection = selectPending(this.deps.engine, store, options.priorityEntryIds);
    const outcomes = new PushOutcomes(startingCursor, progress, this.deps, selection.defer);
    let result: PushPendingMutationsResult;
    const remoteVaultKey = this.deps.getRemoteVaultKey();
    const syncCryptoContext = createSyncCryptoContext(remoteVaultKey);
    try {
      const { engine, fileReader, conflictFileWriter, blobClient, diagnostics, contentRuntime,
        onConflict, now, isDeviceFileExcluded, isExcludedAlias } = this.deps;
      const mutationDeps: PushMutationDeps = {
        engine, fileReader, conflictFileWriter, blobClient, diagnostics, contentRuntime,
        onConflict, now, isDeviceFileExcluded, isExcludedAlias,
        syncCryptoContext,
        assertUploadAllowed,
        remotelyStagedBlobIds: this.remotelyStagedBlobIds,
        blobRetryCache: this.blobRetryCache,
      };
      const mutationCommitter = new PushMutationCommitter(mutationDeps);
      const preparer = new PushMutationPreparer(mutationDeps);
      const batches = preparePushBatches({
        engine,
        timers: hostTimers(),
        load: selection.nextBatch,
        concurrency: this.deps.prepareConcurrency ?? DEFAULT_PUSH_PREPARE_CONCURRENCY,
        prepare: async mutation => {
          progress.register([mutation.mutationId]);
          let path = "<unavailable>";
          try {
            const prepared = await preparer.prepareMutationForCommit(
              store,
              token,
              mutation,
              session.maxFileSizeBytes,
              (metadata) => {
                path = metadata.path;
                this.deps.onFileSyncStarted?.({ operation: mutation.op, path });
              },
            );
            return { mutation, path, prepared };
          } catch (error) {
            this.deps.onFileSyncFailed?.({
              operation: mutation.op,
              path,
              reason: "prepare_failed",
            });
            throw error;
          }
        },
        shouldYield: () => shouldYield() || outcomes.stopped || outcomes.repeatedRetry,
        dispose: ({ prepared }) => {
          if (prepared.kind === "ready") {
            prepared.encryptedBytes = null;
            prepared.release?.();
          }
        },
        hasWaitingReservations: () => this.deps.contentRuntime.hasWaitingReservations,
      });
      for await (const preparedMutations of batches) {
        const committable = outcomes.selectForCommit(preparedMutations);
        if (!committable.length) {
          await onProgress(progress.snapshot());
          if (outcomes.stopped) break;
          continue;
        }

        const { accepted, rejected } = await commitBatch({
          session, store, remoteVaultKey, committable, mutationCommitter, assertUploadAllowed,
          callbacks: this.deps, progress,
          lookupFile: this.deps.deleteVerification?.lookupFile,
          vault: fileReader,
          isExcludedAlias,
          deferMutation: (mutation, path, reason) => outcomes.deferred(mutation, path, reason),
        });
        for (const { mutation, acceptedCursor } of accepted) outcomes.accepted(mutation, acceptedCursor);
        for (const { mutation, result: rejection, path, action } of rejected) {
          let outcome;
          try {
            outcome = await mutationCommitter.handleRejectedPreparedMutation(store, mutation, rejection, path, action);
          } catch (error) {
            this.deps.onFileSyncFailed?.({ operation: mutation.op, path, reason: "rejected" });
            throw error;
          }
          outcomes.rejected(mutation, path, outcome);
        }
        await onProgress(progress.snapshot());
        if (outcomes.stopped) break;
      }

      // Reconcile only after the batch generator releases its byte reservations.
      // The normal scan then replaces a restored file's delete with an upsert.
      if (outcomes.restoredDeletes.length) {
        await this.deps.deleteVerification?.reconcile();
        for (const mutation of outcomes.restoredDeletes) {
          if (isCurrentMutation(await store.getDirtyEntryMutation(mutation.entryId), mutation)) {
            // An ambiguous path must use the scheduler's backoff instead of spinning.
            throw new PushNoProgressError();
          }
        }
      }
      const hasMore = outcomes.hasDeferredWork || await selection.hasMore();
      const checkpoint = engine.checkpoint({
        kind: "push", current: startingCursor, accepted: outcomes.acceptedCursors,
      });
      if (checkpoint.cursor > startingCursor) {
        await store.setCursor(checkpoint.cursor);
      }
      result = outcomes.result(hasMore, checkpoint.needsPull);
    } finally {
      syncCryptoContext.dispose();
    }

    if (outcomes.repeatedRetry && !shouldYield() && !result.shouldPullAfterPush) {
      throw new PushNoProgressError();
    }

    progress.seal();
    await onProgress(progress.snapshot());

    // TODO: Refresh decorations when an existing blocked file becomes syncable.
    if (outcomes.hasBlocked) this.deps.onBlockedSyncFilesChange?.();
    return result;
  }

  async unblockFileSizeBlockedMutations(maxFileSizeBytes: number): Promise<number> {
    const store = this.deps.getSyncStore();
    if (!store) throw new Error("Sync store is not initialized.");
    return unblockFileSizeBlockedMutations(store, maxFileSizeBytes);
  }
}

export class PushNoProgressError extends Error {
  constructor() {
    super("Push repeatedly requeued an entry without accepting it.");
    this.name = "PushNoProgressError";
  }
}
