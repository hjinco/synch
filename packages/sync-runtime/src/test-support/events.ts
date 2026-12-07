import type { LocalFileStat } from "../entries";
import { eventIO, type EventDeps, type LocalEventStore } from "../runtime/event-io";
import { syncStateCoordinator } from "../state/coordination";
import { lazyOperations } from "../wasm/runtime";
import { wasmPath } from "../rules/wasm-path";
import type { EventSource, LocalChangeEvent } from "../wasm/local-ports";
import type { ChangedFile } from "../runtime/change-source";
import { isolatedHost } from "./operations";

export interface LocalEventDeps extends EventDeps {
  getSyncStore(): LocalEventStore | null;
  requireLocalStateForDelete?: boolean;
}

// Deliver vault events through the same Rust entry point and local queue as SyncRuntime.
// Events from one recorder run in order. Separate recorders share only the store's locks.
export function testEvents(deps: LocalEventDeps) {
  const ops = lazyOperations();
  const send = async (event: LocalChangeEvent) => {
    const store = deps.getSyncStore();
    if (!store) throw new Error("Sync store is not initialized.");
    ops().attachState(syncStateCoordinator(store));
    const source: EventSource = {
      path: wasmPath,
      localOnly: !!deps.requireLocalStateForDelete,
      open: file => eventIO(deps, store, file),
      queued: () => {},
    };
    return await ops().handleLocalChange(isolatedHost, source, event, undefined) === "queued";
  };
  function file(content: Uint8Array | ChangedFile["readBytes"], stat?: LocalFileStat | null, currentFile?: ChangedFile["currentFile"]): ChangedFile {
    return { readBytes: typeof content === "function" ? content : async () => content, stat: stat ?? undefined, currentFile };
  }
  return {
    delete: (path: string) => send({ operation: "delete", path }),
    edit: (path: string, ...args: Parameters<typeof file>) => send({ operation: "modify", path, file: file(...args) }),
    rename: (oldPath: string, path: string, ...args: Parameters<typeof file>) =>
      send({ operation: "rename", oldPath, path, fromIncluded: true, file: file(...args) }),
  };
}
