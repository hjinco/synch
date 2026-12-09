import { wasmRuntime } from "../../wasm";
import type { SyncRuntime } from "../../bindings.js";
import type { PresenceSelection } from "../../realtime-contracts";
import { socketIO } from "../connection";
import { stateStore } from "../../state/coordination";
import { testPlatform } from "../../test-support/platform";
import type { SyncStopScope } from "../contracts";
import type { SyncRealtimeClient } from "../../remote/realtime/client";
import type { SyncRuntimeDeps } from "../../host/platform";
import { DEFAULT_SYNC_FILE_RULES, DEFAULT_VAULT_CONFIG_SYNC_RULES } from "../../rules/policy";

export interface LoopHooks extends Partial<Pick<SyncRuntimeDeps,
  "shouldDeferSyncWork" | "onSyncError" | "onLocalChangeQueued" | "onPresenceUpdated" |
  "onPresenceCleared" | "onPresenceAvailabilityChanged" | "onPresenceSessionReset" |
  "onRemoteVaultUnavailable" | "onStorageQuotaExceeded" | "onBlockedSyncFilesChange">> {
  getApiBaseUrl: SyncRuntimeDeps["getApiBaseUrl"];
  getSyncToken: SyncRuntimeDeps["getSyncToken"];
  realtimeClient: Pick<SyncRealtimeClient, "openSession">;
  pushDebounceMs?: number;
  reconnectDelayMs?: number;
  reconnectMaxDelayMs?: number;
  syncRetryBaseDelayMs?: number;
  syncRetryMaxDelayMs?: number;
  onConnectionStateChange?: (state: "connecting" | "live" | "reconnecting") => void;
  onStorageStatusChange?: SyncRuntimeDeps["setStorageStatus"];
  onSyncDeferred?: () => void;
  onIdle?: () => void;
  onRetryScheduled?: (input: { attempt: number; delayMs: number }) => void;
  onError?: (error: unknown) => void;
  onTerminalStop?: SyncRuntimeDeps["onSyncTerminalStop"];
  poll?: boolean;
}

type Pipeline = Pick<ConstructorParameters<typeof SyncRuntime>[1],
  "selection" | "prepareScan" | "preparePull" | "preparePush" | "begin" |
  "scanning" | "changed" | "journal" | "config">;

export class SyncAutoLoop {
  readonly schedule: SyncRuntime;

  private release: () => Promise<void> = async () => {};

  constructor(deps: LoopHooks, pipeline: Pipeline) {
    const platform = testPlatform({
      onSyncError: error => deps.onError?.(error),
      onSyncTerminalStop: deps.onTerminalStop,
      setStorageStatus: status => deps.onStorageStatusChange?.(status),
      setSyncStatus: status => { if (status === "up_to_date") deps.onIdle?.(); },
      ...deps,
    });
    platform.diagnostics.record = event => {
      if (event.type === "connection_state_changed") deps.onConnectionStateChange?.(event.state);
      if (event.type === "work_scheduled" && event.mode === "deferred") deps.onSyncDeferred?.();
      if (event.type === "retry_scheduled") deps.onRetryScheduled?.({ attempt: event.attempt, delayMs: event.delayMs });
    };
    this.schedule = new (wasmRuntime().SyncRuntime)(platform, {
      ...socketIO(platform, () => this.schedule, deps.realtimeClient),
      ...pipeline,
      rules: () => JSON.stringify({
        fileRules: DEFAULT_SYNC_FILE_RULES,
        vaultConfigRules: { ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled: !!deps.poll },
        configDir: ".obsidian",
      }),
      base: deps.reconnectDelayMs,
      max: deps.reconnectMaxDelayMs,
      debounce: deps.pushDebounceMs,
      retryBase: deps.syncRetryBaseDelayMs,
      retryMax: deps.syncRetryMaxDelayMs,
      owners: stateStore,
      history: () => { throw new Error("Unexpected history access"); },
      registerVaultEvents() {},
      async refreshSyncProgress() {},
      release: () => this.release(),
    });
  }

  start() { return this.schedule.startAutoSync(); }
  refreshPolling() { this.schedule.refreshHiddenFolderReconcileTimer(); }
  stop(scope: SyncStopScope = "all-sessions") { this.schedule.stopAutoSync(scope); }
  shutdown(release: () => Promise<void>) { if (!this.schedule.disposed) this.release = release; return this.schedule.dispose(); }
  isActive() { return this.schedule.active(); }
  hasInFlightWork() { return this.schedule.hasInFlightSyncWork(); }
  flushDebouncedPush() { this.schedule.flushPush(); }
  waitForInFlightDrain() { return this.schedule.waitSync(); }
  notifyLocalChange() { this.schedule.notifyLocalChange(); }
  syncNow() { return this.schedule.syncNow(); }
  requestPull() { void this.schedule.requestPull(); }
  async pullOnlyOnce() { await this.schedule.pullOnlyOnce(); }
  ensureRealtimeSession() { return this.schedule.connect(); }
  detachLocalVault() {
    return this.schedule.detachLocalVaultFromServer();
  }
  setStorageStatusWatching(enabled: boolean) { this.schedule.setStorageStatusWatching(enabled); }
  setPresenceWatching(enabled: boolean) { this.schedule.setPresenceWatching(enabled); }
  setPresenceWatchEntryIds(ids: string[]) { this.schedule.setPresenceWatchEntryIds(ids); }
  updatePresence(id: string, selection: PresenceSelection) { this.schedule.updatePresence(id, selection); }
  clearPresence() { this.schedule.clearPresence(); }
  reconnectNow() { void this.schedule.reconnectAutoSync(); }
  resumeConnection() { return this.schedule.resumeAutoSyncConnection(); }
}
