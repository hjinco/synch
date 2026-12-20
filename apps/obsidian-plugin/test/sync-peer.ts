import { MockWebSocket } from "@synch/sync-runtime/testing/integration";
import { vi } from "bun:test";

export function createPeer(cursor = 0, apiVersion = "2026.12.13") {
  const sockets: MockWebSocket[] = [];
  const helloSent = Promise.withResolvers<void>();
  const pageRequested = Promise.withResolvers<void>();
  const hello = Promise.withResolvers<void>();
  const page = Promise.withResolvers<void>();
  class PeerSocket extends MockWebSocket {
    constructor() {
      super();
      sockets.push(this);
      this.onSend = (frame) => {
        if (frame.type === "hello") {
          helloSent.resolve();
          void hello.promise.then(() =>
            this.emitMessage({
              type: "hello_ack",
              apiVersion,
              requestId: frame.requestId,
              cursor,
              policy: { storageLimitBytes: 1000000 },
              storageStatus: { storageUsedBytes: 0, storageLimitBytes: 1000000 },
            }),
          );
        } else if (frame.type === "list_entry_states") {
          pageRequested.resolve();
          void page.promise.then(() =>
            this.emitMessage({
              type: "entry_states_listed",
              requestId: frame.requestId,
              targetCursor: cursor,
              entries: [],
              hasMore: false,
              nextAfter: null,
            }),
          );
        } else if (frame.type === "commit_mutations" && Array.isArray(frame.mutations)) {
          const results = frame.mutations.map(({ mutationId, entryId, baseRevision }) => ({
            status: "accepted",
            mutationId,
            entryId,
            revision: baseRevision + 1,
            cursor: ++cursor,
          }));
          queueMicrotask(() =>
            this.emitMessage({
              type: "commit_mutations_committed",
              requestId: frame.requestId,
              cursor,
              results,
            }),
          );
        }
      };
      queueMicrotask(() => this.emit("open", undefined));
    }
  }
  vi.stubGlobal("WebSocket", PeerSocket);
  return {
    sockets,
    hello,
    page,
    helloSent: helloSent.promise,
    pageRequested: pageRequested.promise,
  };
}
