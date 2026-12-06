import type { FileSyncCallbacks } from "../diagnostics/file-transfer";
import type { SyncWorkProgress } from "../diagnostics/work-progress";
import type { PendingMutationRow } from "../store/records";
import type { PushRun } from "../wasm/bindings.js";
import { choice, flag, list, record, unsigned } from "../wasm/values";
import type { Committable, Deferral } from "./commit/batch";
import type { PreparePushMutationResult, PushMutationRejectionResult, PushPendingMutationsResult } from "./types";

function batchFlow(value: unknown) {
  return choice(value, "continue", "drain", "stop");
}

/** Keep upload handles and callbacks in the host. Rust tracks the drain across batches. */
export class PushOutcomes {
  readonly restoredDeletes: PendingMutationRow[] = [];
  hasDeferredWork = false;
  // Preparation workers poll this between jobs.
  private flow: ReturnType<typeof batchFlow> = "continue";

  get stopped() { return this.flow === "stop"; }
  get yieldPreparation() { return this.flow !== "continue"; }

  constructor(
    private readonly run: PushRun,
    private readonly progress: SyncWorkProgress,
    private readonly callbacks: FileSyncCallbacks,
    private readonly defer: (entryId: string) => void,
  ) {}

  private failed(mutation: PendingMutationRow, path: string, reason: string) {
    this.callbacks.onFileSyncFailed?.({ operation: mutation.op, path, reason });
  }

  selectForCommit(batch: { mutation: PendingMutationRow; path: string; prepared: PreparePushMutationResult }[]) {
    const metadata = batch.map(({ mutation, prepared }) =>
      prepared.kind === "retry" ? { kind: prepared.kind, entryId: mutation.entryId } : { kind: prepared.kind },
    );
    const selection = record(JSON.parse(this.run.prepared(JSON.stringify(metadata))));
    const count = unsigned(selection.count);
    if (count > batch.length) throw new Error("Invalid push batch size");
    this.flow = batchFlow(selection.flow);
    const ready: Committable[] = [];
    for (const { mutation, path, prepared } of batch.slice(0, count)) {
      switch (prepared.kind) {
        case "ready":
          ready.push({ mutation, path, prepared });
          break;
        case "retry":
          this.failed(mutation, path, "requeued");
          break;
        case "deferred":
          this.defer(mutation.entryId);
          this.progress.complete([mutation.mutationId]);
          break;
        case "blocked":
        case "stopAfterBatch":
          this.failed(mutation, path, prepared.reason);
          break;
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

  accepted(batch: { mutation: PendingMutationRow; acceptedCursor: number }[]) {
    if (!batch.length) return;
    this.run.accepted(JSON.stringify(batch.map(({ mutation, acceptedCursor }) => ({
      entryId: mutation.entryId, cursor: acceptedCursor, deleted: mutation.op === "delete",
    }))));
  }

  rejected(mutation: PendingMutationRow, path: string, result: PushMutationRejectionResult) {
    // Workers can finish while the next rejection awaits I/O. Stop admission immediately.
    const metadata = { ...result, entryId: mutation.entryId, baseRevision: mutation.baseRevision };
    this.flow = batchFlow(JSON.parse(this.run.rejected(JSON.stringify(metadata))));
    if (result.status === "retry") this.progress.complete([mutation.mutationId]);
    const reason = { retry: "requeued", stale: "stale_revision", conflict: "conflict" }[result.status];
    this.failed(mutation, path, reason);
  }

  finish(hasMore: boolean) {
    const summary = record(JSON.parse(this.run.finish()));
    const staleMutations = list(summary.staleMutations).map(value => {
      const item = record(value);
      if (typeof item.entryId !== "string") throw new Error("Invalid stale entry ID");
      return { entryId: item.entryId, baseRevision: unsigned(item.baseRevision) };
    });
    const result: PushPendingMutationsResult = {
      cursor: unsigned(summary.cursor),
      mutationsPushed: unsigned(summary.mutationsPushed),
      mutationsRequeued: unsigned(summary.mutationsRequeued),
      filesCreatedOrUpdated: unsigned(summary.filesCreatedOrUpdated),
      filesDeleted: unsigned(summary.filesDeleted),
      conflictsCreated: unsigned(summary.conflictsCreated),
      shouldPullAfterPush: flag(summary.shouldPullAfterPush),
      hasMore,
      ...(staleMutations.length ? { staleMutations } : {}),
      ...(flag(summary.quotaExceeded) ? { stopReason: "storage_quota_exceeded" } : {}),
    };
    return {
      result, checkpoint: unsigned(summary.checkpoint),
      blocked: flag(summary.blocked), repeatedRetry: flag(summary.repeatedRetry),
    };
  }
}
