import { syncStateCoordinator } from "../state/coordination";
import { WriteRecovery } from "../recovery/journal";
import type { SyncRealtimeSession } from "../remote/realtime/protocol";
import { captureDeviceFileRulesVersion } from "../rules/device-file-rules-version";
import type { PullMode } from "../pull-contracts";
import { wasmRuntime } from "../wasm/runtime";
import type { PullOptions, SelectionIO } from "../wasm/pull-ports";
import type { SyncPullServiceDeps, SyncPullStore } from "./pull-deps";
import { createPullIO } from "./pull-io";

export type { PullOnceResult } from "../wasm/pull-ports";
export type { SyncPullServiceDeps } from "./pull-deps";

type Session = Pick<SyncRealtimeSession, "listEntryStates">;

export class SyncPullService {
  private checked?: { store: SyncPullStore; version: number };
  private readonly recovery: WriteRecovery;

  constructor(private readonly deps: SyncPullServiceDeps) {
    this.recovery = new WriteRecovery(deps);
  }

  async recoverPendingWrites() {
    const store = this.deps.getSyncStore();
    if (store) await this.recovery.recover(store);
  }

  async hasNewlyIncludedFiles() {
    const store = this.deps.getSyncStore();
    const version = this.deps.getDeviceFileRulesVersion?.();
    if (!store || this.cached(store, version)) return false;
    return wasmRuntime().hasNewlyIncludedFiles(this.selection(store, version));
  }

  async recoverEntryStates(session: Session, ids: string[], progress = this.deps.onProgress) {
    if (!ids.length) return;
    const { state, io, options } = this.open(session, progress, false);
    await wasmRuntime().recoverEntryStates(state, io, options, ids);
  }

  async pullOnce(session: Session, progress = this.deps.onProgress, mode: PullMode = "bidirectional") {
    const { state, io, options } = this.open(session, progress, mode === "read-only");
    return wasmRuntime().pullOnce(state, io, options);
  }

  private cached(store: SyncPullStore, version?: number) {
    return version !== undefined && this.checked?.store === store && this.checked.version === version;
  }

  private selection(store: SyncPullStore, version?: number): SelectionIO {
    // Storage exclusions can change independently of the device rule version.
    let storageExcluded = false;
    return {
      markers: async () => await store.deferredFiles?.list() ?? [],
      excluded: async path => {
        const decision = this.deps.isDeviceFileExcluded?.(path) ?? false;
        if (typeof decision === "boolean") return decision;
        const excluded = await decision;
        if (excluded) {
          storageExcluded = true;
          this.checked = undefined;
        }
        return excluded;
      },
      remember: clear => {
        this.checked = !clear && !storageExcluded && version !== undefined ? { store, version } : undefined;
      },
    };
  }

  private open(session: Session, progress: SyncPullServiceDeps["onProgress"], readOnly: boolean) {
    const store = this.deps.getSyncStore();
    if (!store) throw new Error("Sync store is not initialized.");
    if (!readOnly) this.deps.assertFileRulesScanned?.();
    const rules = captureDeviceFileRulesVersion(() => this.deps.getDeviceFileRulesVersion?.());
    const options: PullOptions = {
      readOnly, atomicWrites: !!this.deps.vaultAdapter.atomicWrites,
      selection: !!store.deferredFiles && !!this.deps.isDeviceFileExcluded,
      scan: !this.cached(store, rules.version),
      checkExclusions: !!this.deps.vaultAdapter.isExcludedPath,
      concurrency: limit(this.deps.prepareConcurrency ?? 10, 1),
      windowSize: limit(this.deps.applyWindowSize ?? 100, 100),
    };
    const io = createPullIO(this.deps, store, session, this.recovery, this.selection(store, rules.version),
      rules.assertCurrent, progress);
    return { state: syncStateCoordinator(store), io, options };
  }
}

function limit(value: number, fallback: number) {
  return Number.isFinite(value) && value >= 1 ? Math.min(0xffffffff, Math.floor(value)) : fallback;
}
