import type { Checkpoint, CheckpointInput } from "./checkpoint";
import type { ConflictAction, ConflictInput, TextMergeResult } from "./conflict";
import type { ManifestDecision, ManifestEntry, PullAction, PullInput } from "./pull";
import type {
  BatchReadiness, PushInput, PushPlan, RejectionInput, RejectionPlan, UploadInput, UploadPlan,
} from "./push";
import type {
  BaselineUpdate, LocalAction, LocalChange, ReconcileAction, ReconcileInput, ScanEntry, ScanFile,
} from "./reconcile";
import type { PathSelection, VaultPathPolicyRules } from "./rules";
import type {
  RetryInput, ScheduleEvent, ScheduleStatus, SyncConnectionState, WorkAction, WorkResult,
} from "./scheduler";

/** One synchronous engine per vault. All arguments and results are transferable by value. */
export interface SyncEngineContract {
  updateRules(rules: VaultPathPolicyRules): void;
  selectPath(path: string, deleted: boolean): PathSelection;

  planLocalChange(change: LocalChange): LocalAction;
  restoreScanBaselines(excluded: readonly ScanEntry[], entries: readonly ScanEntry[]): BaselineUpdate[];
  filesToHash(files: readonly ScanFile[]): ScanFile[];
  planReconcile(input: ReconcileInput): ReconcileAction[];

  selectManifest(entries: readonly ManifestEntry[]): ManifestDecision[];
  planPull(input: PullInput): PullAction[];
  groupPull(keys: readonly (readonly string[])[]): number[][];
  planConflict(input: ConflictInput): ConflictAction;
  mergeText(base: string, local: string, remote: string): TextMergeResult;

  planPush(input: PushInput): PushPlan;
  planUpload(input: UploadInput): UploadPlan;
  pushBatchSize(input: BatchReadiness): number;
  planRejection(input: RejectionInput): RejectionPlan;
  checkpoint(input: CheckpointInput): Checkpoint;

  dispatch(event: ScheduleEvent): SyncConnectionState | null;
  status(): ScheduleStatus;
  localChange(deferred: boolean): "ignore" | "queue" | "debounce";
  /** Reserve pending work before opening a session. Null means there is no work for this generation. */
  beginBatch(generation: number): WorkAction | null;
  advanceBatch(generation: number, completed: WorkResult): WorkAction | null;
  planRetry(input: RetryInput): { attempt: number; delayMs: number };
  dispose(): void;
}
