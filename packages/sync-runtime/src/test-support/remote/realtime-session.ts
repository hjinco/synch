import { wasmRuntime } from "../../wasm";
import { SyncRealtimeConnectionError, SyncRealtimeError } from "../../realtime-contracts";
import type { SyncRealtimeSession } from "./session-contracts";

export function testSession(overrides: Partial<SyncRealtimeSession> = {}): SyncRealtimeSession {
  const unexpected = async () => {
    throw new Error("unexpected realtime request");
  };
  return {
    share: openScriptedSession,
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
    commitMutations: unexpected,
    ...overrides,
  };
}

type Input<K extends keyof SyncRealtimeSession> =
  SyncRealtimeSession[K] extends (...args: infer A) => unknown ? A[0] : never;

type Frame = { requestId: string } & (
  | { type: "hello" | "detach_local_vault" | "watch_storage_status" | "unwatch_storage_status" | "unwatch_presence" | "presence_clear" }
  | { type: "watch_presence"; entryIds: string[] }
  | { type: "presence_update"; entryId: string; selection: Parameters<SyncRealtimeSession["updatePresence"]>[1] }
  | ({ type: "list_entry_states" } & Input<"listEntryStates">)
  | ({ type: "list_entry_versions" } & Input<"listEntryVersions">)
  | ({ type: "list_deleted_entries" } & Input<"listDeletedEntries">)
  | ({ type: "restore_entry_version" } & Input<"restoreEntryVersion">)
  | { type: "restore_entry_versions"; restores: Input<"restoreEntryVersions"> }
  | { type: "purge_deleted_entries"; entries: Input<"purgeDeletedEntries"> }
  | { type: "commit_mutations"; mutations: Input<"commitMutations"> }
);

function payload<T extends Frame>({ type: _type, requestId: _id, ...input }: T) {
  return input;
}

// Script the peer at the frame boundary. The scheduler uses the same Rust
// session, request IDs, reply routing and cancellation as a real connection.
async function openScriptedSession(this: SyncRealtimeSession) {
  const peer = this;
  const noop = () => {};
  let rejection: unknown;
  const session = new (wasmRuntime().RealtimeSession)({
    callbacks: {
      onCursorAdvanced: noop, onStorageStatusUpdated: noop, onPolicyUpdated: noop,
      onPresenceUpdated: noop, onPresenceCleared: noop, onPresenceAvailabilityChanged: noop,
      onClose: noop, onError: noop,
    },
    start: noop, deadline: () => undefined, detach: noop, disconnect: () => peer.close(),
    send(value) {
      const frame = value as Frame;
      const deliver = (type: string, body: object = {}) =>
        session.receive(JSON.stringify({ ...body, type, requestId: frame.requestId }));
      const reply = (success: string, failure: string, work: Promise<object | void>) => {
        void work.then(value => deliver(success, value || {}), error => {
          // The error factory runs synchronously while decoding the rejection.
          // Keep the original exception so the caller can classify it by identity.
          rejection = error;
          try {
            deliver(failure, { code: "scripted_failure", message: "scripted failure" });
          } finally {
            rejection = undefined;
          }
        });
      };
      switch (frame.type) {
        case "hello": return deliver("hello_ack", {
          cursor: peer.serverCursor, presenceSupported: peer.presenceSupported ?? true,
          policy: { storageLimitBytes: peer.storageLimitBytes, maxFileSizeBytes: peer.maxFileSizeBytes },
          storageStatus: { storageUsedBytes: peer.storageUsedBytes, storageLimitBytes: peer.storageLimitBytes },
        });
        case "watch_storage_status": return peer.watchStorageStatus();
        case "unwatch_storage_status": return peer.unwatchStorageStatus();
        case "watch_presence": return peer.watchPresence(frame.entryIds);
        case "unwatch_presence": return peer.unwatchPresence();
        case "presence_clear": return peer.clearPresence();
        case "presence_update": return peer.updatePresence(frame.entryId, frame.selection);
        case "list_entry_states":
          return reply("entry_states_listed", "entry_states_list_failed", peer.listEntryStates(payload(frame)));
        case "list_entry_versions":
          return reply("entry_versions_listed", "entry_versions_list_failed", peer.listEntryVersions(payload(frame)));
        case "list_deleted_entries":
          return reply("deleted_entries_listed", "deleted_entries_list_failed", peer.listDeletedEntries(payload(frame)));
        case "restore_entry_version":
          return reply("entry_version_restored", "entry_restore_failed", peer.restoreEntryVersion(payload(frame)));
        case "restore_entry_versions":
          return reply("entry_versions_restored", "entry_restore_failed", peer.restoreEntryVersions(frame.restores));
        case "purge_deleted_entries":
          return reply("deleted_entries_purged", "deleted_entries_purge_failed", peer.purgeDeletedEntries(frame.entries));
        case "commit_mutations":
          return reply("commit_mutations_committed", "commit_mutations_failed", peer.commitMutations(frame.mutations));
        case "detach_local_vault":
          return reply("local_vault_detached", "session_error", peer.detachLocalVault());
        default: throw new Error("Unexpected realtime frame");
      }
    },
  }, {
    connection: message => new SyncRealtimeConnectionError(message),
    server: (code, message) => code === "scripted_failure" ? rejection as SyncRealtimeError : new SyncRealtimeError(code, message),
  });
  await session.hello(0);
  return session.share();
}
