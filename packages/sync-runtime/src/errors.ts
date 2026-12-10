/** A stale local plan must be rebuilt, never repaired by only bumping revision. */
export class SyncStateChangedError extends Error {
  readonly code = "local_sync_state_changed";

  constructor() {
    super("Local sync state changed while preparing work; retry with a fresh snapshot.");
    this.name = "SyncStateChangedError";
  }
}

export const localStateErrors = {
  staleLocal: () => new SyncStateChangedError(),
  isStaleLocal: (error: unknown) => error instanceof SyncStateChangedError,
};

export class LocalFilesChangedError extends SyncStateChangedError {
  constructor(readonly paths: string[]) {
    super();
  }
}

export class RecoveryPendingDependenciesError extends Error {
  constructor(readonly entryIds: string[]) {
    super("Recovery is waiting for pending local path changes to sync.");
    this.name = "RecoveryPendingDependenciesError";
  }
}

export class PullLocalSnapshotChangedError extends Error {
  readonly code = "local_snapshot_changed" as const;

  constructor(readonly path: string) {
    super(`Local file changed while adopting remote entry: ${path}`);
    this.name = "PullLocalSnapshotChangedError";
  }
}
