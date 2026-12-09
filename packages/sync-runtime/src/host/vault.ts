import { hostTimers } from "@synch/sync-transport/platform";
import type { SyncContentRuntime } from "../content/content-runtime";
import { FileTransferLog, fileEvents, fileSyncDiagnostics, type FileSyncCallbacks } from "../diagnostics/file-transfer";
import { keySource } from "../crypto/web-crypto";
import type { PullConflictEvent, PullRollbackEvent } from "../pull-contracts";
import type { SyncDiagnostics } from "../diagnostics/types";
import { LocalFilesChangedError, PullLocalSnapshotChangedError, RecoveryPendingDependenciesError, localStateErrors } from "../errors";
import { SyncRealtimeError } from "../realtime-contracts";
import { SyncBlobClient, SyncBlobUploadError } from "../remote/transfer/blob-client";
import type { SyncEventGate } from "../vault/event-gate";
import { fileReads, vaultFiles } from "./files";
import { journals } from "./journal";
import { openEvent, listing, type ChangedFile } from "./local";
import type { SyncRuntimeDeps } from "./platform";

type ConflictEvent = PullConflictEvent | Omit<PullConflictEvent, "reason">;

export function uploadBytes(client: Pick<SyncBlobClient, "uploadBlob">) {
  return async (vaultId: string, beforeRequest: () => void, blobId: string, bytes: Uint8Array) => {
    try {
      await client.uploadBlob(vaultId, blobId, bytes, beforeRequest);
    } catch (error) {
      if (error instanceof SyncBlobUploadError) return error;
      throw error;
    }
  };
}

export function downloadBytes(client: Pick<SyncBlobClient, "downloadBlob">) {
  return (vaultId: string, id: string, beforeRequest?: () => void) => client.downloadBlob(vaultId, id, beforeRequest);
}

function transfers(diagnostics: SyncDiagnostics | undefined, direction: "upload" | "download") {
  return (path: string, size?: number) => new FileTransferLog(diagnostics, direction, path, size ?? null);
}

export function uploadLog(callbacks: FileSyncCallbacks, diagnostics?: SyncDiagnostics) {
  return { uploadEvents: fileEvents(callbacks), uploadTransfer: transfers(diagnostics, "upload") };
}

export function downloadLog(callbacks: FileSyncCallbacks, diagnostics?: SyncDiagnostics) {
  return {
    downloadEvents: fileEvents(callbacks),
    downloadTransfer: transfers(diagnostics, "download"),
    failed(error: unknown, files: { operation: "upsert" | "delete"; path: string }[]) {
      if (error instanceof LocalFilesChangedError) return;
      for (const { operation, path } of files) callbacks.onFileSyncFailed?.({ operation, path, reason: "prepare_failed" });
    },
  };
}

class PushNoProgressError extends Error {
  constructor() {
    super("Push repeatedly requeued an entry without accepting it.");
    this.name = "PushNoProgressError";
  }
}

// The same vault supplies all operations. Rust owns operation lifetimes, store
// selection and authorization timing. Never capture a token, key or file here.
export function vaultPlatform(deps: SyncRuntimeDeps, contentRuntime: SyncContentRuntime, eventGate: SyncEventGate) {
  const vault = deps.vaultAdapter;
  const client = new SyncBlobClient(deps.authorizedRequests);
  const timers = hostTimers();
  const lookupFile = vault.lookupFile?.bind(vault);
  const local = { contentRuntime, eventGate };
  return {
    ...keySource(deps),
    uuid: () => crypto.randomUUID(),
    now: () => Date.now(),
    ...fileReads(vault, contentRuntime, vault, lookupFile),
    ...vaultFiles(vault, eventGate),
    ...journals,
    ...listing({ ...local, scanner: vault, diagnostics: deps.diagnostics }, () => deps.vaultConfigSource.listFiles()),
    openEvent: (file: ChangedFile | null) => openEvent(local, file),
    ...uploadLog(fileSyncDiagnostics(deps.diagnostics, "upload"), deps.diagnostics),
    ...downloadLog(fileSyncDiagnostics(deps.diagnostics, "download"), deps.diagnostics),
    authorize: async (_direction: "upload" | "download") => (await deps.getSyncToken()).vaultId,
    download: downloadBytes(client),
    upload: uploadBytes(client),
    text(bytes: Uint8Array) {
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        return null;
      }
    },
    conflict: (event: ConflictEvent) => deps.notifySyncConflict(event),
    rollback: (event: PullRollbackEvent) => deps.notifyRollbackDetected(event),
    policy: () => deps.getConflictPolicy?.() ?? "conflict-copy",
    retry: localStateErrors.isStaleLocal,
    stale: localStateErrors.staleLocal,
    changed: (paths: string[]) => new LocalFilesChangedError(paths),
    isChanged: (error: unknown) => error instanceof LocalFilesChangedError,
    changedPaths: (error: unknown) => error instanceof LocalFilesChangedError ? error.paths : [],
    snapshotChanged: (path: string) => new PullLocalSnapshotChangedError(path),
    behind: () => new SyncRealtimeError("cursor_ahead_of_server", "Recovery snapshot is behind this device's sync history."),
    waiting: (ids: string[]) => new RecoveryPendingDependenciesError(ids),
    rejection: (code: string, message: string) => new SyncRealtimeError(code, message),
    stalled: () => new PushNoProgressError(),
    timer(ms: number) {
      let cancel!: () => void;
      const done = new Promise<void>(resolve => {
        const timer = timers.setTimeout(resolve, ms);
        cancel = () => { timers.clearTimeout(timer); resolve(); };
      });
      return { done, cancel };
    },
  };
}

export type VaultPlatform = ReturnType<typeof vaultPlatform> & {
  concurrency?: number;
  windowSize?: number;
};
