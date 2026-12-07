/** A stale local plan must be rebuilt, never repaired by only bumping revision. */
export class SyncStateChangedError extends Error {
  readonly code = "local_sync_state_changed";

  constructor() {
    super("Local sync state changed while preparing work; retry with a fresh snapshot.");
    this.name = "SyncStateChangedError";
  }
}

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
