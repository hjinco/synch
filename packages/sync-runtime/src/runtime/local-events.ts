import { wasmPath } from "../rules/wasm-path";
import { wasmRuntime } from "../wasm/runtime";
import type { Change, Observed } from "../wasm/local-ports";
import { localIO } from "../state/mutation-io";
import type { ContentReservation, SyncContentRuntimeDeps } from "../content/content-runtime";
import { readNativeFile, FILE_CHUNK_BYTES, type NativeFileAccess } from "../content/native-files";
import { stateStore, syncStateCoordinator } from "../state/coordination";
import type { ChangedFile, LocalChangeEvent } from "./change-source";
import type {
  SyncEntryStore,
  SyncLocalEntryStore,
  SyncMutationStore,
  SyncReconcileStore,
  SyncRemoteEntryStore,
} from "../store/ports";
import type { SyncEventGateLike } from "../vault/event-gate";
import type { SyncVaultPathAliases } from "../vault/ports";

export interface LocalEventDeps extends SyncContentRuntimeDeps, SyncVaultPathAliases {
  getSyncStore: () => LocalEventStore | null;
  getRemoteVaultKey: () => Uint8Array;
  eventGate?: Pick<SyncEventGateLike, "isSuppressed">;
  /** Hosts with filesystem exclusions must not delete remote-only entries. */
  requireLocalStateForDelete?: boolean;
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

export async function recordChange(deps: LocalEventDeps, event: LocalChangeEvent): Promise<Observed> {
  const { path } = event;
  if (event.operation === "watch") {
    const file = await event.inspect();
    if (!file) return "ignored";
    event = file === "missing" ? { operation: "delete", path } : { operation: "modify", path, file };
  }
  const change: Change = event.operation === "rename"
    ? { operation: "rename", oldPath: wasmPath(event.oldPath), fromIncluded: event.fromIncluded, hasFile: !!event.file }
    : { operation: event.operation };
  return observe(deps, path, change, event.operation === "delete" ? null : event.file);
}

export async function recordDuringPull(deps: LocalEventDeps, path: string, readHash: () => Promise<string | null>) {
  return typeof await observe(deps, path, { operation: "pull" }, null, readHash) !== "string";
}

async function observe(
  deps: LocalEventDeps, path: string, change: Change, file: ChangedFile | null,
  readHash?: () => Promise<string | null>,
): Promise<Observed> {
  const store = deps.getSyncStore();
  if (!store) throw new Error("Sync store is not initialized.");
  const runtime = deps.contentRuntime;
  const io = localIO(() => deps.getRemoteVaultKey(), deps);
  const held: { reservation?: ContentReservation; native?: NativeFileAccess } = {};
  const initial = file?.stat;
  const currentFile = file?.currentFile;
  const readBytes = file?.readBytes;
  try {
    return await wasmRuntime().observeChange(syncStateCoordinator(store), stateStore(store), {
      ...io,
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
    }, wasmPath(path), change, !!deps.requireLocalStateForDelete);
  } finally {
    held.reservation?.release();
    io.dispose();
  }
}
