export type PresencePosition = {
  line: number;
  ch: number;
};

export type PresenceSelection = {
  anchor: PresencePosition;
  head: PresencePosition;
};

export interface SocketClose {
  code: number;
  reason: string;
}

export type PresenceUpdatedPush = {
  presenceId: string;
  entryId: string;
  userId: string;
  displayName: string;
  selection: PresenceSelection;
};

export interface SyncStorageStatus {
  storageUsedBytes: number;
  storageLimitBytes: number;
}

export interface SyncPolicy {
  storageLimitBytes: number;
  maxFileSizeBytes: number;
}

export function rejection(code: string, message: string) {
  return new SyncRealtimeError(code, message);
}

export class SyncRealtimeError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details: {
      expectedBaseRevision?: number;
      receivedBaseRevision?: number;
    } = {},
  ) {
    super(message);
    this.name = "SyncRealtimeError";
  }
}

export class SyncRealtimeConnectionError extends Error {
  readonly cause?: unknown;

  constructor(message: string, options: { cause?: unknown } = {}) {
    super(message);
    this.name = "SyncRealtimeConnectionError";
    this.cause = options.cause;
  }
}
