import { wasmRuntime } from "../wasm/runtime";
import type { PushSummary } from "../wasm/push-ports";
import { unsigned } from "../wasm/values";
import { createSyncCryptoContext } from "../crypto/crypto";
import type { FileSyncCallbacks } from "../diagnostics/file-transfer";
import type { SyncOperationProgress } from "../diagnostics/user-visible-status";
import { SyncWorkProgress } from "../diagnostics/work-progress";
import type { SyncTokenResponse } from "@synch/sync-transport/access";
import type { SyncRealtimeSession } from "../remote/realtime/protocol";
import { captureDeviceFileRulesVersion, DeviceFileRulesChangedError } from "../rules/device-file-rules-version";
import type { SyncVaultFile } from "../vault/ports";
import { stateStore, syncStateCoordinator } from "../state/coordination";
import { PushBlobRetryCache } from "../content-storage/retry-cache";
import type { PushPendingMutationsOptions, PushPendingMutationsResult } from "../scheduler/contracts";
import { createPushIO, type PushMutationDeps, type SyncPushStore } from "./push-io";

export interface SyncPushServiceDeps extends FileSyncCallbacks, Pick<PushMutationDeps,
  "contentRuntime" | "diagnostics" | "fileReader" | "conflictFileWriter" | "blobClient" |
  "isDeviceFileExcluded" | "isExcludedAlias" | "onConflict" | "now"
> {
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

export class SyncPushService {
  private service?: import("../wasm/bindings.js").PushService;
  private readonly blobRetryCache: PushBlobRetryCache;

  constructor(private readonly deps: SyncPushServiceDeps) {
    this.blobRetryCache = new PushBlobRetryCache(deps.contentRuntime);
  }

  private get push() {
    const { PushService } = wasmRuntime();
    return this.service ??= new PushService();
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
    const crypto = createSyncCryptoContext(this.deps.getRemoteVaultKey());
    let summary: PushSummary;
    try {
      const io = createPushIO({
        ...this.deps, store, session, progress, assertUploadAllowed, shouldYield, onProgress,
        syncCryptoContext: crypto, vaultId: token.vaultId, stalled: () => new PushNoProgressError(),
        blobRetryCache: this.blobRetryCache,
      });
      summary = await this.push.pushPending(syncStateCoordinator(store), io, BigInt(unsigned(startingCursor)), BigInt(unsigned(session.maxFileSizeBytes)),
        [...(options.priorityEntryIds ?? [])], this.deps.prepareConcurrency);
    } finally {
      crypto.dispose();
    }
    progress.seal();
    await onProgress(progress.snapshot());
    if (summary.blocked) this.deps.onBlockedSyncFilesChange?.();
    return summary.result;
  }

  async listBlockedSyncFiles() {
    const store = this.deps.getSyncStore();
    if (!store) return [];
    const crypto = createSyncCryptoContext(this.deps.getRemoteVaultKey());
    try {
      return await this.push.listBlockedFiles(store, crypto);
    } finally {
      crypto.dispose();
    }
  }

  async unblockFileSizeBlockedMutations(maxFileSizeBytes: number): Promise<number> {
    const store = this.deps.getSyncStore();
    if (!store) throw new Error("Sync store is not initialized.");
    return this.push.unblockUploads(syncStateCoordinator(store), stateStore(store), store, BigInt(unsigned(maxFileSizeBytes)));
  }
}

export class PushNoProgressError extends Error {
  constructor() {
    super("Push repeatedly requeued an entry without accepting it.");
    this.name = "PushNoProgressError";
  }
}
