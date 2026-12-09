import type { SyncTokenResponse } from "@synch/sync-transport/access";
import { keySource } from "../crypto/web-crypto";
import { fileEvents, type FileSyncCallbacks } from "../diagnostics/file-transfer";
import type { SyncDiagnostics } from "../diagnostics/types";
import {
  LocalFilesChangedError, PullLocalSnapshotChangedError, RecoveryPendingDependenciesError, SyncStateChangedError,
} from "../errors";
import type { PullConflictEvent, PullRollbackEvent } from "../pull-contracts";
import { SyncRealtimeError } from "../realtime-contracts";
import type { SyncBlobClient } from "../remote/transfer/blob-client";
import { DeviceFileRulesChangedError } from "../rules/device-file-rules-version";
import type { SyncConflictPolicy } from "../rules/types";
import type { SyncStore } from "../store/ports";
import type { SyncEventGateLike } from "../vault/event-gate";
import { assertWritableVaultPath, writeVaultBinary } from "../vault/vault-writer";
import { pathAccess, transfers, vaultContent, vaultWrites } from "./files";
import { WriteRecovery, type RecoveryDeps, type RecoveryStore } from "./journal";
import { eventIO } from "./local";

export interface PullOptions {
  atomicWrites: boolean;
  selection: boolean;
  checkExclusions: boolean;
  /** Rust defaults, floors and bounds these host settings. */
  concurrency?: number;
  windowSize?: number;
}

type FileEvent = { operation: "upsert" | "delete"; path: string; revision: number };

type Transfer = import("../diagnostics/types").TransferLog;

export interface PullDeps extends RecoveryDeps, FileSyncCallbacks {
  diagnostics?: SyncDiagnostics;
  getConflictPolicy?: () => SyncConflictPolicy;
  eventGate?: SyncEventGateLike;
  blobClient: Pick<SyncBlobClient, "downloadBlob">;
  shouldUseLatestRemoteVersion?: (path: string) => boolean;
  prepareConcurrency?: number;
  onRollbackDetected?: (event: PullRollbackEvent) => void;
  now?: () => number;
  getSyncToken: () => Promise<SyncTokenResponse>;
  getDeviceFileRulesVersion?: () => number | undefined;
  applyWindowSize?: number;
  onRemoteStatesChange?: () => void;
}

function pullWrites(deps: PullDeps) {
  const vault = deps.vaultAdapter;
  const writes = vaultWrites(vault, deps.eventGate);
  return {
    hidden: pathAccess(vault).hidden,
    remove: writes.remove,
    moveFile: writes.rename,
    writable: (path: string) => assertWritableVaultPath(vault, path),
    onlyChild: async (path: string) => !!await vault.isOnlyChild?.(path),
    async respell(from: string, to: string) {
      assertWritableVaultPath(vault, from);
      assertWritableVaultPath(vault, to);
      await vault.rename(from, to);
    },
    writeCopy: (path: string, bytes: Uint8Array) => writeVaultBinary(vault, path, bytes),
    writeFile: (path: string, bytes: Uint8Array, transfer: Transfer) => transfer.run("write", () => writes.write(path, bytes)),
    suppress: writes.suppress,
    ...fileEvents(deps),
    conflict: (event: PullConflictEvent) => deps.onConflict?.(event),
    changed: (paths: string[]) => new LocalFilesChangedError(paths),
    queued: () => deps.onLocalMutationQueued?.(),
  };
}

export function pullHost(deps: PullDeps) {
  const vault = deps.vaultAdapter;
  const recovery = new WriteRecovery(deps);
  const version = () => deps.getDeviceFileRulesVersion?.();
  function check(expected?: number) {
    if (version() !== expected) throw new DeviceFileRulesChangedError();
  }
  const files = {
    check,
    download(vaultId: string, expected: number | undefined, id: string, log: Transfer) {
      return deps.blobClient.downloadBlob(vaultId, id, log, () => check(expected));
    },
    ...vaultContent(deps.contentRuntime, vault),
    transfer: transfers(deps.diagnostics, "download"),
    atomicWrites: !!vault.atomicWrites,
    snapshotChanged: (path: string) => new PullLocalSnapshotChangedError(path),
  };
  const events = {
    contentRuntime: deps.contentRuntime,
    getRemoteVaultKey: () => deps.getRemoteVaultKey(),
    areSameFilePaths: vault.areSameFilePaths?.bind(vault),
  };
  const observed = eventIO(events, null);
  return {
    version, check, files,
    excluded: (path: string) => deps.isDeviceFileExcluded?.(path) ?? false,
    journal: (store: RecoveryStore) => recovery.journal(store),
    ...keySource(deps),
    authorize: async () => (await deps.getSyncToken()).vaultId,
    observePath: () => observed,
    application: {
      ...pullWrites(deps), check,
      recovery: (store: RecoveryStore) => recovery.host(store),
      invalidate: (store: RecoveryStore) => recovery.invalidate(store),
      cleanup: (store: RecoveryStore, id: string) => store.textMerges.remove(id),
    },
    queued: () => deps.onLocalMutationQueued?.(),
    changedPaths: (error: unknown) => error instanceof LocalFilesChangedError ? error.paths : [],
    behind: () => new SyncRealtimeError("cursor_ahead_of_server", "Recovery snapshot is behind this device's sync history."),
    waiting: (ids: string[]) => new RecoveryPendingDependenciesError(ids),
    changed: () => deps.onRemoteStatesChange?.(),
    rollback: (event: PullRollbackEvent) => deps.onRollbackDetected?.(event),
    ...pathAccess(vault),
    allowed: (path: string, deleted: boolean) => deps.shouldApplyRemotePath?.(path, deleted) !== false,
    managed: (path: string) => !!deps.shouldUseLatestRemoteVersion?.(path),
    exists: files.exists,
    now: () => (deps.now ?? Date.now)(),
    retry: (error: unknown) => error instanceof SyncStateChangedError,
    stale: () => new SyncStateChangedError(),
    policy: () => deps.getConflictPolicy?.() ?? "conflict-copy",
    failed: (error: unknown, files: FileEvent[]) => {
      if (error instanceof LocalFilesChangedError) return;
      for (const { operation, path } of files) deps.onFileSyncFailed?.({ operation, path, reason: "prepare_failed" });
    },
    options(store: SyncStore): PullOptions {
      return {
        atomicWrites: !!deps.vaultAdapter.atomicWrites,
        selection: !!store.deferredFiles && !!deps.isDeviceFileExcluded,
        checkExclusions: !!deps.vaultAdapter.isExcludedPath,
        concurrency: deps.prepareConcurrency,
        windowSize: deps.applyWindowSize,
      };
    },
  };
}
