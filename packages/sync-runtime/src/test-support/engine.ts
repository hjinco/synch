// Individual operations for host adapter integration tests.
export { testEvents } from "./events";
export { SyncBlobClient } from "../remote/transfer/blob-client";
import { SyncRealtimeClient as Client, type SessionHandle } from "../remote/realtime/client";
import type { SyncRealtimeSession } from "./remote/session-contracts";
export type { SyncRealtimeSession };

// Spies on the real client can supply a scripted peer with its own cursor.
export const SyncRealtimeClient: {
  new (...args: ConstructorParameters<typeof Client>): Client;
  prototype: {
    openSession(...args: Parameters<Client["openSession"]>): Promise<SessionHandle | SyncRealtimeSession>;
  };
} = Client;
export type { RemoteEntryState } from "../pull-contracts";
export { pushWithConcurrentEdit } from "./fixtures/acceptance";
export { createAutoLoop, createRealtimeClient, pushNow } from "./scheduler";
export { testScan, testPull } from "./operations";
