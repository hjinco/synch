import type { FileSyncCallbacks } from "../diagnostics/file-transfer";
import type { SyncWorkProgress } from "../diagnostics/work-progress";
import type { PendingMutationRow } from "../store/records";
import type { Committable, Deferral } from "./commit/batch";
import type {
  PreparePushMutationResult, PushMutationRejectionResult, PushPendingMutationsResult, StalePushMutation,
} from "./types";

/** Track one push across batches. Only an acknowledgement clears an entry's retry history. */
export class PushOutcomes {
  readonly acceptedCursors: number[] = [];
  readonly restoredDeletes: PendingMutationRow[] = [];
  private readonly requeued = new Set<string>();
  private readonly stale: StalePushMutation[] = [];
  private mutationsRequeued = 0;
  private filesDeleted = 0;
  private conflictsCreated = 0;
  private stopReason?: "storage_quota_exceeded";
  private cursor: number;
  hasDeferredWork = false;
  hasBlocked = false;
  repeatedRetry = false;

  constructor(
    cursor: number,
    private readonly progress: SyncWorkProgress,
    private readonly callbacks: FileSyncCallbacks,
    private readonly defer: (entryId: string) => void,
  ) {
    this.cursor = cursor;
  }

  get stopped() { return !!this.stopReason || this.stale.length > 0; }

  private failed(mutation: PendingMutationRow, path: string, reason: string) {
    this.callbacks.onFileSyncFailed?.({ operation: mutation.op, path, reason });
  }

  private retry(mutation: PendingMutationRow, path: string, reason = "requeued") {
    this.mutationsRequeued++;
    if (this.requeued.has(mutation.entryId)) this.repeatedRetry = true;
    this.requeued.add(mutation.entryId);
    this.failed(mutation, path, reason);
  }

  selectForCommit(batch: { mutation: PendingMutationRow; path: string; prepared: PreparePushMutationResult }[]) {
    const ready: Committable[] = [];
    for (const { mutation, path, prepared } of batch) {
      switch (prepared.kind) {
        case "ready":
          ready.push({ mutation, path, prepared });
          break;
        case "retry":
          this.retry(mutation, path);
          break;
        case "deferred":
          this.defer(mutation.entryId);
          this.progress.complete([mutation.mutationId]);
          break;
        case "blocked":
          this.failed(mutation, path, prepared.reason);
          this.hasBlocked = true;
          break;
        case "stopAfterBatch":
          this.failed(mutation, path, prepared.reason);
          this.stopReason = prepared.reason;
          return ready;
        default:
          prepared satisfies never;
      }
    }
    return ready;
  }

  deferred(mutation: PendingMutationRow, path: string, reason: Deferral) {
    if (reason === "restored") this.restoredDeletes.push(mutation);
    if (reason !== "excluded") this.hasDeferredWork = true;
    this.defer(mutation.entryId);
    this.progress.complete([mutation.mutationId]);
    this.failed(mutation, path, reason === "excluded" ? reason : `delete_${reason}`);
  }

  accepted(mutation: PendingMutationRow, cursor: number) {
    this.cursor = Math.max(this.cursor, cursor);
    this.acceptedCursors.push(cursor);
    if (mutation.op === "delete") this.filesDeleted++;
    this.requeued.delete(mutation.entryId);
  }

  rejected(mutation: PendingMutationRow, path: string, result: PushMutationRejectionResult) {
    switch (result.status) {
      case "retry":
        this.progress.complete([mutation.mutationId]);
        this.retry(mutation, path);
        break;
      case "stale":
        this.stale.push({ entryId: mutation.entryId, baseRevision: mutation.baseRevision });
        this.retry(mutation, path, "stale_revision");
        break;
      case "conflict":
        this.conflictsCreated += result.conflictsCreated;
        this.failed(mutation, path, "conflict");
        break;
      default:
        result satisfies never;
    }
  }

  result(hasMore: boolean, needsPull: boolean): PushPendingMutationsResult {
    return {
      cursor: this.cursor,
      mutationsPushed: this.acceptedCursors.length,
      mutationsRequeued: this.mutationsRequeued,
      filesCreatedOrUpdated: this.acceptedCursors.length - this.filesDeleted,
      filesDeleted: this.filesDeleted,
      conflictsCreated: this.conflictsCreated,
      shouldPullAfterPush: this.stale.length > 0 || needsPull,
      hasMore,
      ...(this.stale.length ? { staleMutations: this.stale } : {}),
      ...(this.stopReason ? { stopReason: this.stopReason } : {}),
    };
  }
}
