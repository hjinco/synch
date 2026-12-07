import type { EventIO } from "../wasm/local-ports";
import { localIO } from "../state/mutation-io";
import type { ContentReservation, SyncContentRuntimeDeps } from "../content/content-runtime";
import { readNativeFile, FILE_CHUNK_BYTES, type NativeFileAccess } from "../content/native-files";
import { stateStore } from "../state/coordination";
import type { ChangedFile } from "./change-source";
import type {
  SyncEntryStore,
  SyncLocalEntryStore,
  SyncMutationStore,
  SyncReconcileStore,
  SyncRemoteEntryStore,
} from "../store/ports";
import type { SyncEventGateLike } from "../vault/event-gate";
import type { SyncVaultPathAliases } from "../vault/ports";

export interface EventDeps extends SyncContentRuntimeDeps, SyncVaultPathAliases {
  getRemoteVaultKey: () => Uint8Array;
  eventGate?: Pick<SyncEventGateLike, "isSuppressed">;
}

export interface LocalEventStore
  extends Pick<SyncEntryStore, "deleteEntry" | "getEntryById" | "getEntryByPath" | "getOrCreateEntryId">,
    Pick<
      SyncLocalEntryStore,
      "applyLocalState" | "getLocalStateById" | "getLocalStateByPath"
    >,
    Pick<
      SyncRemoteEntryStore,
      "getRemoteStateById"
    >,
    Pick<SyncReconcileStore, "applyReconcileEntryUpdates">,
    Pick<SyncMutationStore, "getDirtyEntryMutation" | "listDirtyEntries"> {}

export function eventIO(
  deps: EventDeps, store: LocalEventStore, file: ChangedFile | null,
  readHash?: () => Promise<string | null>,
): EventIO {
  const runtime = deps.contentRuntime;
  const io = localIO(() => deps.getRemoteVaultKey(), deps);
  const held: { reservation?: ContentReservation; native?: NativeFileAccess } = {};
  const initial = file?.stat;
  const currentFile = file?.currentFile;
  const readBytes = file?.readBytes;
  return {
    ...io,
    owners: stateStore(store),
    dispose() {
      held.reservation?.release();
      io.dispose();
    },
    suppressed: path => !!deps.eventGate?.isSuppressed(path),
    async reserve() {
      const size = initial?.size ?? 0;
      if (currentFile) held.native = await runtime.nativeReader(size);
      held.reservation = await runtime.reserve(held.native ? FILE_CHUNK_BYTES : size);
    },
    async read() {
      if (readHash) {
        const hash = await readHash();
        return hash === null ? null : { hash, stat: null };
      }
      // Keep the event paths for identity. A queued rename can move the live file.
      const current = currentFile?.();
      if (held.native && current) {
        const { hash, stat } = await readNativeFile(held.native, current.path);
        return { hash, stat };
      }
      if (!readBytes) throw new Error("Missing local file reader.");
      const { hash } = await runtime.hashAndReturnBytes(await readBytes());
      const stat = current ?? initial;
      return { hash, stat: stat ? { mtime: stat.mtime, size: stat.size } : null };
    },
    localAt: path => store.getLocalStateByPath(path),
    local: id => store.getLocalStateById(id),
    visible: async path => (await store.getEntryByPath(path))?.entryId ?? null,
    remote: id => store.getRemoteStateById(id),
    identify: path => store.getOrCreateEntryId(path),
    dirty: id => store.getDirtyEntryMutation(id),
    deletes: async () => (await store.listDirtyEntries()).filter(p => p.op === "delete"),
    forget: id => store.deleteEntry(id),
    refresh: row => store.applyLocalState(row),
    apply: update => store.applyReconcileEntryUpdates([update]),
  };
}
