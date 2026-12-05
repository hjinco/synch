import type { SyncEngineContract } from "../contracts/engine";
import type { VaultPathPolicyRules } from "../contracts/rules";
import type { RetryInput, ScheduleEvent, WorkAction, WorkResult } from "../contracts/scheduler";
import { DEFAULT_SYNC_FILE_RULES } from "../rules/file-rules";
import { DEFAULT_VAULT_CONFIG_SYNC_RULES } from "../rules/vault-config-rules";
import { copyPathRules, selectPath } from "../rules/vault-path-policy";
import { checkpoint } from "./checkpoint";
import { planConflict } from "./conflict/resolution";
import { mergeText3 } from "./conflict/text-merge";
import { selectManifest } from "./pull/ownership";
import { groupPullByResources, planPull } from "./pull/plan";
import { pushBatchSize } from "./push/batch";
import { planPush, planRejection, planUpload } from "./push/plan";
import { restoreScanBaselines } from "./reconcile/baselines";
import { planLocalChange } from "./reconcile/local";
import { filesToHash, planReconcile } from "./reconcile/plan";
import { WorkQueue } from "./scheduler/queue";
import { retryDelay } from "./scheduler/retry";
import { scheduleLocalChange } from "./scheduler/scheduling";
import { transition, type LoopState } from "./scheduler/transitions";

export class SyncEngine implements SyncEngineContract {
  private rules: VaultPathPolicyRules;
  private state: LoopState = { connection: "stopped", execution: "idle", generation: 0 };
  private work = new WorkQueue();
  private retries = 0;

  constructor(options: { rules?: VaultPathPolicyRules } = {}) {
    this.rules = copyPathRules(options.rules ?? {
      fileRules: DEFAULT_SYNC_FILE_RULES,
      vaultConfigRules: DEFAULT_VAULT_CONFIG_SYNC_RULES,
      configDir: "",
    });
  }

  updateRules(rules: VaultPathPolicyRules) {
    this.rules = copyPathRules(rules);
  }

  selectPath(path: string, deleted: boolean) {
    return selectPath(path, this.rules, deleted);
  }

  readonly planLocalChange = planLocalChange;
  readonly restoreScanBaselines = restoreScanBaselines;
  readonly filesToHash = filesToHash;
  readonly planReconcile = planReconcile;
  readonly selectManifest = selectManifest;
  readonly planPull = planPull;
  readonly groupPull = groupPullByResources;
  readonly planConflict = planConflict;
  readonly mergeText = mergeText3;
  readonly planPush = planPush;
  readonly planUpload = planUpload;
  readonly pushBatchSize = pushBatchSize;
  readonly planRejection = planRejection;
  readonly checkpoint = checkpoint;

  status() {
    return {
      generation: this.state.generation,
      active: this.state.connection !== "stopped",
      liveAndIdle: this.state.connection === "live" && this.state.execution === "idle",
      pendingPull: this.work.hasPending("pull"),
      pendingPush: this.work.hasPending("push"),
    };
  }

  dispatch(event: ScheduleEvent) {
    if (typeof event === "object") {
      if (event.kind === "requeue") this.work.retry(event.priority ?? undefined);
      else if (event.work === "both") {
        this.work.queue("pull");
        this.work.queue("push");
      } else this.work.queue(event.work);
      return null;
    }
    if (event === "reset-retry") {
      this.retries = 0;
      return null;
    }
    const { state, notify } = transition(this.state, event);
    this.state = state;
    if (event === "stop") {
      this.work = new WorkQueue();
      this.retries = 0;
    }
    return notify ?? null;
  }

  localChange(deferred: boolean) {
    const action = scheduleLocalChange(this.state.connection !== "stopped", deferred);
    if (action === "queue") this.work.queue("push");
    return action;
  }

  private isCurrent(generation: number) {
    return this.state.connection !== "stopped" && generation === this.state.generation;
  }

  beginBatch(generation: number) {
    if (!this.isCurrent(generation) || !this.work.hasPending()) return null;
    this.dispatch("drain");
    this.work.begin();
    return this.work.next();
  }

  advanceBatch(generation: number, completed: WorkResult): WorkAction | null {
    if (!this.isCurrent(generation)) return null;
    const reason = this.work.complete(completed);
    return reason ? { kind: "stop", reason } : this.work.next();
  }

  planRetry(input: RetryInput) {
    const attempts = input.kind === "sync" ? this.retries++ : input.attempts;
    return { attempt: attempts + 1, delayMs: retryDelay(attempts, input.baseMs, input.maxMs) };
  }

  dispose() {
    this.dispatch("stop");
  }
}
