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
import { getContiguousAcceptedCursor } from "../state/cursor/accepted";
import type { SyncCursorStore, SyncMutationStore, SyncStore } from "../store/ports";
import type { PendingMutationRow } from "../store/records";
import { commitBatch, type Committable } from "./commit/batch";
import { PushMutationCommitter } from "./commit/committer";
import { preparePushBatches } from "./preparation/batches";
import { PushMutationPreparer } from "./preparation/prepare";
import { unblockFileSizeBlockedMutations } from "./selection/blocked";
import { selectPending } from "./selection/pending";
import type { LocalFileReader, PreparePushMutationResult, PushConflictEvent, PushMutationStore } from "./types";
import { PushBlobRetryCache } from "./upload/retry-cache";

// CPU/task fan-out stays separate from the shared source-byte budget and
// adaptive network concurrency. Prepared results retain their byte reservation.
const DEFAULT_PUSH_PREPARE_CONCURRENCY = 12;

export interface SyncPushServiceDeps extends SyncContentRuntimeDeps, FileSyncCallbacks {
  diagnostics?: SyncDiagnostics;
  getSyncToken: () => Promise<SyncTokenResponse>;
  getSyncStore: () => SyncPushStore | null;
  getRemoteVaultKey: () => Uint8Array;
  isDeviceFileExcluded?: (path: string) => boolean;
  getDeviceFileRulesVersion?: () => number;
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
  extends SyncCursorStore, Pick<SyncStore, "deferredFiles">,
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
    let cursor = startingCursor;
    let checkpointCursor = startingCursor;
    let mutationsPushed = 0;
    let mutationsRequeued = 0;
    let filesCreatedOrUpdated = 0;
    let filesDeleted = 0;
    let conflictsCreated = 0;
    let blockedSyncFiles = 0;
    let shouldPullAfterPush = false;
    const acceptedCursors: number[] = [];
    const staleMutations: StalePushMutation[] = [];
    // Allow one immediate retry after requeueing; repeated churn must use the
    // auto loop's retry backoff instead of keeping an unbounded drain alive.
    const requeuedEntries = new Set<string>();
    let requeueLimitReached = false;
    const recordRequeue = (entryId: string) => {
      if (requeuedEntries.has(entryId)) requeueLimitReached = true;
      requeuedEntries.add(entryId);
    };
    let hasMore = false;
    let stopAfterCurrentBatch = false;
    let stopReason: PushPendingMutationsResult["stopReason"];

    const selection = selectPending(store, options.priorityEntryIds);
    const remoteVaultKey = this.deps.getRemoteVaultKey();
    const syncCryptoContext = createSyncCryptoContext(remoteVaultKey);
    try {
      const mutationDeps = {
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
        remotelyStagedBlobIds: this.remotelyStagedBlobIds,
        blobRetryCache: this.blobRetryCache,
      };
      const mutationCommitter = new PushMutationCommitter(mutationDeps);
      for await (const preparedMutations of this.preparePendingMutations(
        new PushMutationPreparer(mutationDeps),
        store,
        token,
        session,
        progress,
        () => shouldYield() || shouldPullAfterPush || requeueLimitReached,
        selection.nextBatch,
      )) {
        const committable: Committable[] = [];

        selectForCommit: for (const { mutation, prepared, path } of preparedMutations) {
          switch (prepared.kind) {
            case "ready":
              committable.push({ mutation, prepared, path });
              break;
            case "retry":
              mutationsRequeued += 1;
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
              stopAfterCurrentBatch = true;
              stopReason = prepared.reason;
              break selectForCommit;
            default:
              prepared satisfies never;
          }
        }

        if (committable.length === 0) {
          await onProgress(progress.snapshot());
          if (stopAfterCurrentBatch) {
            break;
          }
          continue;
        }

        const { accepted, rejected } = await commitBatch({
          session, store, remoteVaultKey, committable, mutationCommitter, assertUploadAllowed,
          callbacks: this.deps, progress,
        });
        for (const { mutation, acceptedCursor } of accepted) {
          cursor = Math.max(cursor, acceptedCursor);
          acceptedCursors.push(acceptedCursor);
          if (mutation.op === "upsert") filesCreatedOrUpdated += 1;
          else filesDeleted += 1;
          mutationsPushed += 1;
          requeuedEntries.delete(mutation.entryId);
        }

        for (const { mutation, result: batchResult, path } of rejected) {
          let result;
          try {
            result = await mutationCommitter.handleRejectedPreparedMutation(
              store,
              mutation,
              batchResult,
            );
          } catch (error) {
            this.deps.onFileSyncFailed?.({
              operation: mutation.op,
              path,
              reason: "rejected",
            });
            throw error;
          }
          if (result.status === "stale") {
            shouldPullAfterPush = true;
            staleMutations.push({ entryId: mutation.entryId, baseRevision: mutation.baseRevision });
            this.deps.onFileSyncFailed?.({
              operation: mutation.op,
              path,
              reason: "stale_revision",
            });
            mutationsRequeued += 1;
            recordRequeue(mutation.entryId);
            stopAfterCurrentBatch = true;
          } else {
            conflictsCreated += result.conflictsCreated;
            this.deps.onFileSyncFailed?.({ operation: mutation.op, path, reason: "conflict" });
          }
        }
        await onProgress(progress.snapshot());
        if (stopAfterCurrentBatch) {
          break;
        }
      }

      hasMore = await selection.hasMore();
      checkpointCursor = getContiguousAcceptedCursor(
        checkpointCursor,
        acceptedCursors,
      );
      if (checkpointCursor > startingCursor) {
        await store.setCursor(checkpointCursor);
      }
      shouldPullAfterPush =
        shouldPullAfterPush ||
        acceptedCursors.some((acceptedCursor) => acceptedCursor > checkpointCursor);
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
      mutationsPushed,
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

  private preparePendingMutations(
    preparer: PushMutationPreparer,
    store: SyncPushStore,
    token: SyncTokenResponse,
    session: Pick<SyncRealtimeSession, "commitMutations" | "maxFileSizeBytes">,
    progress: SyncWorkProgress,
    shouldYield: () => boolean,
    nextBatch: ReturnType<typeof selectPending>["nextBatch"],
  ): AsyncGenerator<
    Array<{
      mutation: PendingMutationRow;
      prepared: PreparePushMutationResult;
      path: string;
    }>
  > {
    return preparePushBatches(
      nextBatch,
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
      shouldYield,
      ({ prepared }) => {
        if (prepared.kind === "ready") {
          prepared.encryptedBytes = null;
          prepared.release?.();
        }
      },
    );
  }
}

export class PushNoProgressError extends Error {
  constructor() {
    super("Push repeatedly requeued an entry without accepting it.");
    this.name = "PushNoProgressError";
  }
}
