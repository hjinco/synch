import type { LocalFileStat } from "../entries";
import { eventIO, type EventDeps, type LocalEventStore } from "../runtime/event-io";
import { syncStateCoordinator } from "../state/coordination";
import { wasmRuntime } from "../wasm/runtime";
import { wasmPath } from "../rules/wasm-path";
import type { Change } from "../wasm/local-ports";
import type { ChangedFile } from "../runtime/change-source";

export interface LocalEventDeps extends EventDeps {
  getSyncStore(): LocalEventStore | null;
  requireLocalStateForDelete?: boolean;
}

export function testEvents(deps: LocalEventDeps) {
  const send = async (path: string, change: Change, file: ChangedFile | null) => {
    const store = deps.getSyncStore();
    if (!store) throw new Error("Sync store is not initialized.");
    return typeof await wasmRuntime().observeChange(syncStateCoordinator(store), eventIO(deps, store, file),
      wasmPath(path), change, !!deps.requireLocalStateForDelete) !== "string";
  };
  function file(content: Uint8Array | ChangedFile["readBytes"], stat?: LocalFileStat | null, currentFile?: ChangedFile["currentFile"]): ChangedFile {
    return { readBytes: typeof content === "function" ? content : async () => content, stat: stat ?? undefined, currentFile };
  }
  return {
    delete: (path: string) => send(path, { operation: "delete" }, null),
    edit: (path: string, ...args: Parameters<typeof file>) => send(path, { operation: "modify" }, file(...args)),
    rename: (oldPath: string, path: string, ...args: Parameters<typeof file>) =>
      send(path, { operation: "rename", oldPath: wasmPath(oldPath), fromIncluded: true, hasFile: true }, file(...args)),
  };
}
