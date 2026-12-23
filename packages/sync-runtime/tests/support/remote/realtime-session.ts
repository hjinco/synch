import type { SocketListeners, SocketIO } from "../../../src/transport/realtime/socket";
import type { SyncRealtimeCallbacks } from "./session-contracts";
import {
  SyncRealtimeConnectionError,
  SyncRealtimeError,
} from "../../../src/transport/realtime/contracts";
import type { SyncRealtimeSession } from "./session-contracts";

export function testSession(overrides: Partial<SyncRealtimeSession> = {}): SyncRealtimeSession {
  const unexpected = async () => {
    throw new Error("unexpected realtime request");
  };
  return {
    transport() {
      return scriptedTransport(this);
    },
    serverCursor: 0,
    storageUsedBytes: 0,
    storageLimitBytes: 100_000_000,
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

type Input<K extends keyof SyncRealtimeSession> = SyncRealtimeSession[K] extends (
  ...args: infer A
) => unknown
  ? A[0]
  : never;

type Frame = { requestId: string } & (
  | {
      type:
        | "hello"
        | "detach_local_vault"
        | "watch_storage_status"
        | "unwatch_storage_status"
        | "unwatch_presence"
        | "presence_clear";
    }
  | { type: "watch_presence"; entryIds: string[] }
  | {
      type: "presence_update";
      entryId: string;
      selection: Parameters<SyncRealtimeSession["updatePresence"]>[1];
    }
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
function scriptedTransport(peer: SyncRealtimeSession): SocketIO {
  const noop = () => {};
  let rejection: unknown;
  let session: SocketListeners;
  return {
    async connect(listener) {
      session = listener;
    },
    start: noop,
    scheduleRenewal: noop,
    deadline: () => undefined,
    detach: () => peer.close(),
    disconnect: noop,
    send(value) {
      const frame = value as Frame;
      const deliver = (type: string, body: object = {}) =>
        session.receive(JSON.stringify({ ...body, type, requestId: frame.requestId }));
      const reply = (success: string, failure: string, work: Promise<object | void>) => {
        void work.then(
          (value) => deliver(success, value || {}),
          (error) => {
            // The error factory runs synchronously while decoding the rejection.
            // Keep the original exception so the caller can classify it by identity.
            rejection = error;
            try {
              deliver(failure, { code: "scripted_failure", message: "scripted failure" });
            } finally {
              rejection = undefined;
            }
          },
        );
      };
      switch (frame.type) {
        case "hello":
          return deliver("hello_ack", {
            apiVersion: "2026.12.13",
            cursor: peer.serverCursor,
            presenceSupported: peer.presenceSupported ?? true,
            policy: { storageLimitBytes: peer.storageLimitBytes },
            storageStatus: {
              storageUsedBytes: peer.storageUsedBytes,
              storageLimitBytes: peer.storageLimitBytes,
            },
          });
        case "watch_storage_status":
          return peer.watchStorageStatus();
        case "unwatch_storage_status":
          return peer.unwatchStorageStatus();
        case "watch_presence":
          return peer.watchPresence(frame.entryIds);
        case "unwatch_presence":
          return peer.unwatchPresence();
        case "presence_clear":
          return peer.clearPresence();
        case "presence_update":
          return peer.updatePresence(frame.entryId, frame.selection);
        case "list_entry_states":
          return reply(
            "entry_states_listed",
            "entry_states_list_failed",
            peer.listEntryStates(payload(frame)),
          );
        case "list_entry_versions":
          return reply(
            "entry_versions_listed",
            "entry_versions_list_failed",
            peer.listEntryVersions(payload(frame)),
          );
        case "list_deleted_entries":
          return reply(
            "deleted_entries_listed",
            "deleted_entries_list_failed",
            peer.listDeletedEntries(payload(frame)),
          );
        case "restore_entry_version":
          return reply(
            "entry_version_restored",
            "entry_restore_failed",
            peer.restoreEntryVersion(payload(frame)),
          );
        case "restore_entry_versions":
          return reply(
            "entry_versions_restored",
            "entry_restore_failed",
            peer.restoreEntryVersions(frame.restores),
          );
        case "purge_deleted_entries":
          return reply(
            "deleted_entries_purged",
            "deleted_entries_purge_failed",
            peer.purgeDeletedEntries(frame.entries),
          );
        case "commit_mutations":
          return reply(
            "commit_mutations_committed",
            "commit_mutations_failed",
            peer.commitMutations(frame.mutations),
          );
        case "detach_local_vault":
          return reply("local_vault_detached", "session_error", peer.detachLocalVault());
        default:
          throw new Error("Unexpected realtime frame");
      }
    },
    errors: {
      connection: (message) => new SyncRealtimeConnectionError(message),
      server: (code, message) =>
        code === "scripted_failure" ? rejection : new SyncRealtimeError(code, message),
    },
  };
}

// Scheduler tests can queue server events before the socket opens.
export function scriptedEvents() {
  let listener: SocketListeners | undefined;
  const pending: Array<(session: SocketListeners) => void> = [];
  function send(event: (session: SocketListeners) => void) {
    if (listener) event(listener);
    else pending.push(event);
  }
  const frame = (body: object) => send((session) => session.receive(JSON.stringify(body)));
  let failure: Error | undefined;
  const callbacks: SyncRealtimeCallbacks = {
    onCursorAdvanced: (cursor) => frame({ type: "cursor_advanced", cursor }),
    onStorageStatusUpdated: (storageStatus) =>
      frame({ type: "storage_status_updated", storageStatus }),
    onPolicyUpdated: (policy, storageStatus) =>
      frame({ type: "policy_updated", policy, storageStatus }),
    onPresenceUpdated: (update) => frame({ type: "presence_updated", ...update }),
    onPresenceCleared: (presenceId) => frame({ type: "presence_cleared", presenceId }),
    onPresenceAvailabilityChanged: (enabled) => frame({ type: "presence_availability", enabled }),
    onClose: (event) => send((session) => session.disconnected(event.code, event.reason)),
    onError: (error) =>
      send((session) => {
        failure = error;
        session.receive(
          JSON.stringify({ type: "session_error", code: "test_error", message: error.message }),
        );
      }),
  };
  return {
    callbacks,
    bind(io: SocketIO): SocketIO {
      const server = io.errors.server.bind(io.errors);
      io.errors.server = (code, message) =>
        code === "test_error" ? failure : server(code, message);
      return {
        ...io,
        async connect(session, signal) {
          await io.connect(session, signal);
          listener = session;
          for (const event of pending.splice(0)) event(session);
        },
      };
    },
  };
}
