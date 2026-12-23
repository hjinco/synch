// Individual operations for host adapter integration tests.
export { testEvents } from "./events";
export { SyncBlobClient } from "../../src/transport/transfer/blob-client";
import {
  SyncRealtimeClient as Client,
  type SocketSource,
} from "../../src/transport/realtime/client";
import type { SyncRealtimeSession } from "./remote/session-contracts";
export type { SyncRealtimeSession };

// Spies on the real client can supply a scripted peer with its own cursor.
export const SyncRealtimeClient: {
  new (...args: ConstructorParameters<typeof Client>): Client;
  prototype: {
    openSession(
      ...args: Parameters<Client["openSession"]>
    ): Promise<SocketSource | SyncRealtimeSession>;
  };
} = Client;
export type { RemoteEntryState } from "./remote/pull";
export { pushWithConcurrentEdit } from "./fixtures/acceptance";
export { createAutoLoop, createRealtimeClient, pushNow } from "./scheduler";
export { testScan, testPull } from "./operations";
