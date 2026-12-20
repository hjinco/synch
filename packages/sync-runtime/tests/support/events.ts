import type { SyncContentRuntimeDeps } from "@synch/sync-runtime/content";
import { fileReads, pathAccess, vaultFiles } from "../../src/host/files";
import type {
  LocalFileStat,
  SyncVaultAccess,
  SyncVaultPathAliases,
} from "@synch/sync-runtime/vault";
import { openEvent, type ChangedFile, type LocalChangeEvent } from "../../src/host/local";
import type { SyncStore } from "@synch/sync-runtime/store";
import { attachTestStore, testEventRuntime } from "./platform";

export interface LocalEventDeps extends SyncContentRuntimeDeps, SyncVaultPathAliases {
  getRemoteVaultKey(): Uint8Array;
  getSyncStore(): SyncStore | null;
  vaultAdapter?: SyncVaultAccess;
  requireLocalStateForDelete?: boolean;
}

// Deliver vault events through the same Rust entry point and local queue as SyncRuntime.
// Events from one recorder run in order. Separate recorders share only the store's locks.
export function testEvents(deps: LocalEventDeps) {
  const vault = deps.vaultAdapter;
  const { ops, handleLocalChange } = testEventRuntime({
    contentRuntime: deps.contentRuntime,
    vault: {
      getRemoteVaultKey: () => deps.getRemoteVaultKey(),
      ...(vault && { ...fileReads(vault, deps.contentRuntime, vault), ...vaultFiles(vault) }),
      ...pathAccess(vault ?? deps),
      checkHidden: deps.requireLocalStateForDelete ?? !!vault?.isExcludedPath,
      openEvent: (file) => openEvent(deps, file),
    },
  });
  const send = async (event: LocalChangeEvent) => {
    await attachTestStore(ops, deps.getSyncStore());
    return (await handleLocalChange(event)) === "queued";
  };
  function file(
    content: Uint8Array | ChangedFile["readBytes"],
    stat?: LocalFileStat | null,
  ): ChangedFile {
    return {
      readBytes: typeof content === "function" ? content : async () => content,
      stat: stat ?? undefined,
    };
  }
  return {
    send,
    delete: (path: string) => send({ operation: "delete", path }),
    edit: (path: string, ...args: Parameters<typeof file>) =>
      send({ operation: "modify", path, file: file(...args) }),
    rename: (oldPath: string, path: string, ...args: Parameters<typeof file>) =>
      send({ operation: "rename", oldPath, path, fromIncluded: true, file: file(...args) }),
  };
}
