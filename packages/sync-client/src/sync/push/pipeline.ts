import { isCurrentMutation } from "../store/mutation-version";
import type { SyncEngineContract } from "@synch/sync-engine";
import { hostTimers } from "../../platform/timers";
import type { ConflictFileWriter } from "../conflict/conflict-file";
import type { SyncContentRuntimeDeps } from "../content/content-runtime";
import { createSyncCryptoContext } from "../crypto/crypto";
import type { FileSyncCallbacks } from "../diagnostics/file-transfer";
import type { SyncDiagnostics } from "../diagnostics/types";
import type { SyncOperationProgress } from "../diagnostics/user-visible-status";
import { SyncWorkProgress } from "../diagnostics/work-progress";
import type { SyncTokenResponse } from "../remote/access/client";
import type { SyncRealtimeSession } from "../remote/realtime/protocol";
import type { SyncBlobClient } from "../remote/transfer/blob-client";
import { captureDeviceFileRulesVersion, DeviceFileRulesChangedError } from "../rules/device-file-rules-version";
import type { SyncVaultFile } from "../vault/ports";
import type { SyncCursorStore, SyncLocalEntryStore, SyncMutationStore, SyncStore } from "../store/ports";
import type { PendingMutationRow } from "../store/records";
import { commitBatch, type Committable } from "./commit/batch";
import { PushMutationCommitter } from "./commit/committer";
import { preparePushBatches } from "./preparation/batches";
import { PushMutationPreparer } from "./preparation/prepare";
import { unblockFileSizeBlockedMutations } from "./selection/blocked";
import { selectPending } from "./selection/pending";
import type { LocalFileReader, PushConflictEvent, PushMutationStore } from "./types";
import { PushBlobRetryCache } from "../content-storage/retry-cache";

// CPU/task fan-out stays separate from the shared working memory budget and
// adaptive network concurrency. Prepared results retain their byte reservation.
const DEFAULT_PUSH_PREPARE_CONCURRENCY = 12;

export interface SyncPushServiceDeps extends SyncContentRuntimeDeps, FileSyncCallbacks {
  engine: SyncEngineContract;
  diagnostics?: SyncDiagnostics;
  getSyncToken: () => Promise<SyncTokenResponse>;
  getSyncStore: () => SyncPushStore | null;
  getRemoteVaultKey: () => Uint8Array;
  isDeviceFileExcluded?: (path: string) => boolean;
  isExcludedAlias?: (path: string) => boolean | Promise<boolean>;
  getDeviceFileRulesVersion?: () => number;
  deleteVerification?: {
    lookupFile: (path: string) => Promise<SyncVaultFile | null>;
    reconcile(): Promise<unknown>;
  };
  fileReader: LocalFileReader;
  conflictFileWriter?: ConflictFileWriter;
  blobClient: Pick<SyncBlobClient, "uploadBlob">;
  prepareConcurrency?: number;
  onProgress?: (progress: SyncOperationProgress) => Promise<void>;
  onConflict?: (event: PushConflictEvent) => void;
  onBlockedSyncFilesChange?: () => void;
  now?: () => number;
}

export interface SyncPushStore
  extends SyncCursorStore, Pick<SyncStore, "deferredFiles">, Pick<SyncLocalEntryStore, "getLocalStateByPath" | "listLocalStates">,
    Pick<
      SyncMutationStore,
      "listBlockedDirtyEntriesByReason" | "listDirtyEntries" | "updateDirtyEntry"
    >,
    PushMutationStore {}

export type StalePushMutation = Pick<PendingMutationRow, "entryId" | "baseRevision">;

export interface PushPendingMutationsOptions {
  /** Drain these entries before admitting the rest of the pending queue. */
  priorityEntryIds?: readonly string[];
}

export interface PushPendingMutationsResult {
  cursor: number;
  mutationsPushed: number;
  mutationsRequeued: number;
  filesCreatedOrUpdated: number;
  filesDeleted: number;
  conflictsCreated: number;
  shouldPullAfterPush: boolean;
  hasMore: boolean;
  staleMutations?: StalePushMutation[];
  stopReason?: "storage_quota_exceeded";
}

export class SyncPushService {
  private readonly engine: SyncEngineContract;
  private readonly remotelyStagedBlobIds = new Set<string>();
  private readonly blobRetryCache: PushBlobRetryCache;

  constructor(private readonly deps: SyncPushServiceDeps) {
    this.engine = deps.engine;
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
    let cursor = startingCursor;
    let mutationsRequeued = 0;
    let filesCreatedOrUpdated = 0;
    let filesDeleted = 0;
    let conflictsCreated = 0;
    let blockedSyncFiles = 0;
    let shouldPullAfterPush: boolean;
    const acceptedCursors: number[] = [];
    const staleMutations: StalePushMutation[] = [];
    // Allow one immediate retry after requeueing; repeated churn must use the
    // auto loop's retry backoff instead of keeping an unbounded drain alive.
    const requeuedEntries = new Set<string>();
    let requeueLimitReached = false;
    const recordRequeue = (entryId: string) => {
      mutationsRequeued += 1;
      if (requeuedEntries.has(entryId)) requeueLimitReached = true;
      requeuedEntries.add(entryId);
    };
    const restoredDeletes: PendingMutationRow[] = [];
    let hasMore = false;
    let stopReason: PushPendingMutationsResult["stopReason"];

    const selection = selectPending(this.engine, store, options.priorityEntryIds);
    const remoteVaultKey = this.deps.getRemoteVaultKey();
    const syncCryptoContext = createSyncCryptoContext(remoteVaultKey);
    try {
      const mutationDeps = {
        engine: this.engine,
        fileReader: this.deps.fileReader,
        conflictFileWriter: this.deps.conflictFileWriter,
        blobClient: this.deps.blobClient,
        diagnostics: this.deps.diagnostics,
        contentRuntime: this.deps.contentRuntime,
        onConflict: this.deps.onConflict,
        now: this.deps.now,
        syncCryptoContext,
        assertUploadAllowed,
        isDeviceMutationExcluded: this.deps.isDeviceFileExcluded,
        isExcludedAlias: this.deps.isExcludedAlias,
        remotelyStagedBlobIds: this.remotelyStagedBlobIds,
        blobRetryCache: this.blobRetryCache,
      };
      const mutationCommitter = new PushMutationCommitter(mutationDeps);
      const preparer = new PushMutationPreparer(mutationDeps);
      const batches = preparePushBatches(
        this.engine,
        hostTimers(),
        selection.nextBatch,
        this.deps.prepareConcurrency ?? DEFAULT_PUSH_PREPARE_CONCURRENCY,
        async (mutation) => {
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
        () => shouldYield() || staleMutations.length > 0 || requeueLimitReached,
        ({ prepared }) => {
          if (prepared.kind === "ready") {
            prepared.encryptedBytes = null;
            prepared.release?.();
          }
        },
        () => this.deps.contentRuntime.hasWaitingReservations,
      );
      for await (const preparedMutations of batches) {
        const committable: Committable[] = [];

        selectForCommit: for (const { mutation, prepared, path } of preparedMutations) {
          switch (prepared.kind) {
            case "ready":
              committable.push({ mutation, prepared, path });
              break;
            case "retry":
              recordRequeue(mutation.entryId);
              this.deps.onFileSyncFailed?.({ operation: mutation.op, path, reason: "requeued" });
              break;
            case "deferred":
              selection.defer(mutation.entryId);
              progress.complete([mutation.mutationId]);
              break;
            case "blocked":
              this.deps.onFileSyncFailed?.({ operation: mutation.op, path, reason: prepared.reason });
              blockedSyncFiles += 1;
              break;
            case "stopAfterBatch":
              this.deps.onFileSyncFailed?.({ operation: mutation.op, path, reason: prepared.reason });
              stopReason = prepared.reason;
              break selectForCommit;
            default:
              prepared satisfies never;
          }
        }

        if (committable.length === 0) {
          await onProgress(progress.snapshot());
          if (stopReason) {
            break;
          }
          continue;
        }

        const { accepted, rejected } = await commitBatch({
          session, store, remoteVaultKey, committable, mutationCommitter, assertUploadAllowed,
          callbacks: this.deps, progress,
          lookupFile: this.deps.deleteVerification?.lookupFile,
          vault: this.deps.fileReader,
          isExcludedAlias: this.deps.isExcludedAlias,
          deferMutation: (mutation, path, reason) => {
            if (reason === "restored") restoredDeletes.push(mutation);
            if (reason !== "excluded") hasMore = true;
            selection.defer(mutation.entryId);
            progress.complete([mutation.mutationId]);
            this.deps.onFileSyncFailed?.({
              operation: mutation.op, path, reason: reason === "excluded" ? reason : `delete_${reason}`,
            });
          },
        });
        for (const { mutation, acceptedCursor } of accepted) {
          cursor = Math.max(cursor, acceptedCursor);
          acceptedCursors.push(acceptedCursor);
          if (mutation.op === "upsert") filesCreatedOrUpdated += 1;
          else filesDeleted += 1;
          requeuedEntries.delete(mutation.entryId);
        }

        for (const { mutation, result: batchResult, path, action } of rejected) {
          let result;
          try {
            result = await mutationCommitter.handleRejectedPreparedMutation(
              store,
              mutation,
              batchResult,
              path,
              action,
            );
          } catch (error) {
            this.deps.onFileSyncFailed?.({
              operation: mutation.op,
              path,
              reason: "rejected",
            });
            throw error;
          }
          if (result.status === "retry") {
            progress.complete([mutation.mutationId]);
            recordRequeue(mutation.entryId);
            this.deps.onFileSyncFailed?.({ operation: mutation.op, path, reason: "requeued" });
          } else if (result.status === "stale") {
            staleMutations.push({ entryId: mutation.entryId, baseRevision: mutation.baseRevision });
            this.deps.onFileSyncFailed?.({
              operation: mutation.op,
              path,
              reason: "stale_revision",
            });
            recordRequeue(mutation.entryId);
          } else {
            conflictsCreated += result.conflictsCreated;
            this.deps.onFileSyncFailed?.({ operation: mutation.op, path, reason: "conflict" });
          }
        }
        await onProgress(progress.snapshot());
        if (stopReason || staleMutations.length) {
          break;
        }
      }

      // Reconcile only after the batch generator releases its byte reservations.
      // The normal scan then replaces a restored file's delete with an upsert.
      if (restoredDeletes.length) {
        await this.deps.deleteVerification?.reconcile();
        for (const mutation of restoredDeletes) {
          if (isCurrentMutation(await store.getDirtyEntryMutation(mutation.entryId), mutation)) {
            // An ambiguous path must use the scheduler's backoff instead of spinning.
            throw new PushNoProgressError();
          }
        }
      }
      hasMore ||= await selection.hasMore();
      const checkpoint = this.engine.checkpoint({
        kind: "push", current: startingCursor, accepted: acceptedCursors,
      });
      if (checkpoint.cursor > startingCursor) {
        await store.setCursor(checkpoint.cursor);
      }
      shouldPullAfterPush = staleMutations.length > 0 || checkpoint.needsPull;
    } finally {
      syncCryptoContext.dispose();
    }

    if (requeueLimitReached && !shouldYield() && !shouldPullAfterPush) {
      throw new PushNoProgressError();
    }

    progress.seal();
    await onProgress(progress.snapshot());

    // TODO: Refresh decorations when an existing blocked file becomes syncable.
    if (blockedSyncFiles > 0) {
      this.deps.onBlockedSyncFilesChange?.();
    }

    return {
      cursor,
      mutationsPushed: acceptedCursors.length,
      mutationsRequeued,
      filesCreatedOrUpdated,
      filesDeleted,
      conflictsCreated,
      shouldPullAfterPush,
      hasMore,
      ...(staleMutations.length > 0 ? { staleMutations } : {}),
      ...(stopReason ? { stopReason } : {}),
    };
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
