import { checkpoint, type CheckpointInput } from "./checkpoint";
import { comparePendingChange, needsConflictCopy, pendingPaths } from "./conflict/resolution";
import { mergeText3 } from "./conflict/text-merge";
import { isAutoMergeTextPath, shouldRequireBaseBlob } from "./conflict/text-merge-policy";
import { latestManagedOwners } from "./pull/ownership";
import { planPullPath } from "./pull/paths";
import { groupPullByResources, planPull, type PullInput } from "./pull/plan";
import { pushBatchSize } from "./push/batch";
import { isCurrentMutation, referencesBaseBlob } from "./push/mutation";
import { isMissingBlob, planPush, planRejection, type PushInput } from "./push/plan";
import { restoreScanBaselines } from "./reconcile/baselines";
import { canSkipHash, localStateForMatchingHash, planServerBackedDelete } from "./reconcile/local";
import { filesToHash, planReconcile, type ReconcileInput } from "./reconcile/plan";
import { DEFAULT_SYNC_FILE_RULES } from "./rules/file-rules";
import { DEFAULT_VAULT_CONFIG_SYNC_RULES } from "./rules/vault-config-rules";
import {
  decideVaultPathSync, isExcludedByDeviceFileRules, shouldApplyRemoteVaultPath,
  shouldUseLatestRemoteVaultConfig, type VaultPathPolicyRules,
} from "./rules/vault-path-policy";
import { WorkQueue, type WorkResult } from "./scheduler/queue";
import { retryDelay } from "./scheduler/retry";
import { scheduleLocalChange, type SyncWork } from "./scheduler/scheduling";
import { transition, type LoopEvent, type LoopState } from "./scheduler/transitions";

/** One instance per vault. Only the runtime may commit changes to durable storage. */
export class SyncEngine {
  static readonly isCurrentMutation = isCurrentMutation;
  static readonly isAutoMergeTextPath = isAutoMergeTextPath;

  private rules: VaultPathPolicyRules;
  private state: LoopState = { connection: "stopped", execution: "idle", generation: 0 };
  private work = new WorkQueue();
  private retries = 0;

  constructor(options: { rules?: VaultPathPolicyRules } = {}) {
    this.rules = options.rules ?? {
      fileRules: DEFAULT_SYNC_FILE_RULES,
      vaultConfigRules: DEFAULT_VAULT_CONFIG_SYNC_RULES,
      configDir: "",
    };
  }

  updateRules(rules: VaultPathPolicyRules) {
    this.rules = rules;
  }

  includes(path: string) {
    return decideVaultPathSync(path, this.rules).kind === "sync";
  }

  excludesDeviceFile(path: string) {
    return isExcludedByDeviceFileRules(path, this.rules);
  }

  acceptsRemote(path: string, deleted: boolean) {
    return shouldApplyRemoteVaultPath(path, this.rules, { deleted });
  }

  prefersRemote(path: string) {
    return shouldUseLatestRemoteVaultConfig(path, this.rules);
  }

  readonly filesToHash = filesToHash;
  readonly restoreScanBaselines = restoreScanBaselines;
  readonly canSkipHash = canSkipHash;
  readonly localStateForMatchingHash = localStateForMatchingHash;
  readonly planServerBackedDelete = planServerBackedDelete;
  readonly shouldRequireBaseBlob = shouldRequireBaseBlob;

  planReconcile(input: ReconcileInput) {
    return planReconcile(input);
  }

  readonly latestManagedOwners = latestManagedOwners;
  readonly resolvePullPath = planPullPath;
  readonly groupPull = groupPullByResources;
  readonly comparePendingChange = comparePendingChange;
  readonly needsConflictCopy = needsConflictCopy;
  readonly pendingPaths = pendingPaths;
  readonly mergeText = mergeText3;

  planPull(input: PullInput) {
    return planPull(input);
  }

  readonly referencesBaseBlob = referencesBaseBlob;
  readonly pushBatchSize = pushBatchSize;
  readonly isMissingBlob = isMissingBlob;
  readonly planRejection = planRejection;

  planPush(input: PushInput) {
    return planPush(input);
  }

  checkpoint(input: CheckpointInput) {
    return checkpoint(input);
  }

  readonly retryDelay = retryDelay;

  get generation() { return this.state.generation; }
  isActive() { return this.state.connection !== "stopped"; }
  isCurrent(run: number) { return this.isActive() && run === this.generation; }
  isLiveAndIdle() { return this.state.connection === "live" && this.state.execution === "idle"; }

  dispatch(event: LoopEvent) {
    const { state, notify } = transition(this.state, event);
    this.state = state;
    if (event === "stop") {
      this.work = new WorkQueue();
      this.retries = 0;
    }
    return notify;
  }

  localChange(deferred: boolean) {
    const action = scheduleLocalChange(this.isActive(), deferred);
    if (action === "queue") this.queue("push");
    return action;
  }

  queue(work: SyncWork) { this.work.queue(work); }
  hasPending(work?: SyncWork) { return this.work.hasPending(work); }
  beginBatch() { this.work.begin(); }
  nextWork() { return this.work.next(); }

  applyResult(run: number, result: WorkResult) {
    if (!this.isCurrent(run)) return;
    return this.work.complete(result);
  }

  requeue(priority?: readonly string[]) { this.work.retry(priority); }
  resetRetry() { this.retries = 0; }

  nextRetry(baseMs: number, maxMs: number) {
    const delayMs = retryDelay(this.retries, baseMs, maxMs);
    return { attempt: ++this.retries, delayMs };
  }
}
