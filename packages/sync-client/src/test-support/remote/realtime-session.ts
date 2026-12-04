import type { SyncRealtimeSession } from "../../sync/remote/realtime/protocol";

export function testSession(overrides: Partial<SyncRealtimeSession> = {}): SyncRealtimeSession {
  const unexpected = async () => {
    throw new Error("unexpected realtime request");
  };
  return {
    serverCursor: 0,
    storageUsedBytes: 0,
    storageLimitBytes: 100_000_000,
    maxFileSizeBytes: 3_000_000,
    watchStorageStatus() {},
    unwatchStorageStatus() {},
    watchPresence() {},
    unwatchPresence() {},
    updatePresence() {},
    clearPresence() {},
    close() {},
    async detachLocalVault() {},
    listEntryStates: unexpected,
    listEntryVersions: unexpected,
    listDeletedEntries: unexpected,
    restoreEntryVersion: unexpected,
    restoreEntryVersions: unexpected,
    purgeDeletedEntries: unexpected,
    commitMutation: unexpected,
    commitMutations: unexpected,
    ...overrides,
  };
}
