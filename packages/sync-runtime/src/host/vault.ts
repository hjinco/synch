import { hostTimers } from "@synch/sync-transport/platform";
import type { SyncContentRuntime } from "../content/runtime";
import { webCryptoHost } from "../crypto/web-crypto";
import type { PushConflictEvent, PullConflictEvent, PullRollbackEvent } from "./events";
import type { SyncDiagnosticEvent } from "../diagnostics/types";
import {
  LocalFilesChangedError,
  PullLocalSnapshotChangedError,
  RecoveryPendingDependenciesError,
  localStateErrors,
} from "../errors";
import { rejection } from "../transport/realtime/contracts";
import { SyncBlobClient, SyncBlobUploadError } from "../transport/transfer/blob-client";
import { fileReads, vaultFiles } from "./files";
import { splitJournal } from "../store/journal";
import { createBatchYield, createScanYield, openEvent, listing, type ChangedFile } from "./local";
import type { SyncEngineDeps } from "./platform";

class PushNoProgressError extends Error {
  constructor() {
    super("Push repeatedly requeued an entry without accepting it.");
    this.name = "PushNoProgressError";
  }
}

// The same vault supplies all operations. Rust owns operation lifetimes, store
// selection and authorization timing. Never capture a token, key or file here.
export function vaultPlatform(deps: SyncEngineDeps, contentRuntime: SyncContentRuntime) {
  const vault = deps.vaultAdapter;
  const blobs: Pick<SyncBlobClient, "uploadBlob" | "downloadBlob" | "transferV3"> =
    new SyncBlobClient(deps.authorizedRequests);
  const timers = hostTimers();
  const events = {
    record: (event: SyncDiagnosticEvent) => deps.diagnostics.record(event),
    ...(deps.diagnostics.recordFormatted && {
      recordFormatted: deps.diagnostics.recordFormatted.bind(deps.diagnostics),
    }),
    flush: async () => {
      await deps.diagnostics.flush?.();
    },
  };
  const lookupFile = vault.lookupFile?.bind(vault);
  return {
    ...webCryptoHost,
    getRemoteVaultKey: () => deps.getRemoteVaultKey(),
    uuid: () => crypto.randomUUID(),
    now: () => Date.now(),
    ...fileReads(vault, contentRuntime, vault, lookupFile, deps.diagnostics),
    yieldUpload: createScanYield(),
    yieldBatch: createBatchYield(),
    ...vaultFiles(vault),
    splitJournal,
    ...listing({ contentRuntime, scanner: vault, diagnostics: deps.diagnostics }, () =>
      deps.vaultConfigSource.listFiles(),
    ),
    openEvent: (file: ChangedFile | null, path: string) =>
      openEvent({ contentRuntime, vaultAdapter: vault, diagnostics: deps.diagnostics }, file, path),
    uploadEvents: events,
    downloadEvents: events,
    authorize: async (_direction: "upload" | "download") => (await deps.getSyncToken()).vaultId,
    blobs,
    isUploadError: (error: unknown) => error instanceof SyncBlobUploadError,
    text(bytes: Uint8Array) {
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        return null;
      }
    },
    conflict: (event: PushConflictEvent | PullConflictEvent) => deps.notifySyncConflict(event),
    rollback: (event: PullRollbackEvent) => deps.notifyRollbackDetected(event),
    policy: () => deps.getConflictPolicy?.(),
    stale: localStateErrors.staleLocal,
    changed: (paths: string[]) => new LocalFilesChangedError(paths),
    isChanged: (error: unknown) => error instanceof LocalFilesChangedError,
    changedPaths: (error: LocalFilesChangedError) => error.paths,
    snapshotChanged: (path: string) => new PullLocalSnapshotChangedError(path),
    waiting: (ids: string[]) => new RecoveryPendingDependenciesError(ids),
    rejection,
    stalled: () => new PushNoProgressError(),
    timer(ms: number) {
      let cancel!: () => void;
      const done = new Promise<void>((resolve) => {
        const timer = timers.setTimeout(resolve, ms);
        cancel = () => {
          timers.clearTimeout(timer);
          resolve();
        };
      });
      return { done, cancel };
    },
  };
}

export type VaultPlatform = ReturnType<typeof vaultPlatform> & {
  concurrency?: number;
  windowSize?: number;
};
