import { downloadVerifiedContent } from "../content-storage/read";
import { decryptSyncMetadata, encryptSyncMetadata } from "../crypto/crypto";
import type {
  DeletedEntryPageCursor, EntryVersion, EntryVersionPageCursor, PurgeDeletedEntryPayload,
  RestorableEntry, SyncEntryVersionPreview, SyncEntryVersionsPage,
} from "../history-contracts";
import type { SyncRealtimeSession } from "../remote/realtime/protocol";
import { wasmPath } from "../rules/wasm-path";
import type { Operations } from "../wasm/bindings.js";
import type { Prepare, Reader, Restore, Versions } from "../wasm/history-ports";
import type { HistoryDeps, SyncVersionHistoryStore } from "./contracts";

function versions(session: SyncRealtimeSession): Versions {
  return { list: (entryId, before, limit) => session.listEntryVersions({ entryId, before, limit }) };
}

export function bindHistory(ops: () => Operations, deps: HistoryDeps) {
  const reader: Reader = {
    decrypt: (cipher, context) => decryptSyncMetadata(deps.getRemoteVaultKey(), cipher, context),
  };

  function prepare(store: SyncVersionHistoryStore): Prepare {
    return {
      dirty: async id => !!await store.getDirtyEntryMutation(id),
      async reseal(cipher, source, target) {
        const metadata = await reader.decrypt(cipher, source);
        return encryptSyncMetadata(deps.getRemoteVaultKey(), metadata, target);
      },
    };
  }

  function restore(session: SyncRealtimeSession, local: Prepare): Restore {
    return {
      ...local, ...versions(session),
      one: payload => session.restoreEntryVersion(payload),
      batch: async payloads => (await session.restoreEntryVersions(payloads))?.results,
      pull: async () => deps.pullOnce(session),
      recover: async () => deps.recoverUnconfirmedRestore(session),
    };
  }

  async function preview(id: string, version: EntryVersion | null, fallback: string): Promise<SyncEntryVersionPreview> {
    const plan = await ops().versionPreview(reader, id, version, wasmPath(fallback));
    if (plan.status === "unavailable") return plan;
    const { vaultId } = await deps.getSyncToken();
    const { bytes } = await downloadVerifiedContent(deps, {
      vaultId, blobId: plan.blobId, expectedHash: plan.hash, ciphertext: "discard",
      hashError: "Version preview hash does not match metadata.",
    });
    const details = { path: plan.path, reason: plan.reason, capturedAt: plan.capturedAt };
    const mimeType = ops().previewImageType(bytes.subarray(0, 12));
    if (mimeType) return { ...details, status: "image", mimeType, bytes };
    try {
      return { ...details, status: "text", text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
    } catch {
      return { ...details, status: "unavailable", message: "This version is not a UTF-8 text file." };
    }
  }

  return {
    async listEntryVersionsForPath(path: string, before: EntryVersionPageCursor | null, limit: number): Promise<SyncEntryVersionsPage | null> {
      const store = deps.getStore();
      const entry = ops().listedHistoryEntry(await store.getEntryByPath(path));
      if (!entry) return null;
      return deps.withRealtimeSession(async session => {
        const page = await ops().versionPage(versions(session), entry.entryId, before, limit);
        const dirty = !!await store.getDirtyEntryMutation(entry.entryId);
        return { path, dirty, versions: page.versions, hasMore: page.hasMore, nextBefore: page.nextBefore };
      });
    },
    async previewEntryVersionForPath(path: string, version: EntryVersion) {
      const entry = ops().requireHistoryEntry(await deps.getStore().getEntryByPath(path));
      return preview(entry.entryId, version, path);
    },
    async previewDeletedEntry(id: string, fallback: string) {
      const version = await deps.withRealtimeSession(session => ops().latestVersion(versions(session), id));
      return preview(id, version, fallback);
    },
    listDeletedEntries(before: DeletedEntryPageCursor | null, limit: number) {
      return deps.withRealtimeSession(async session => {
        const page = await session.listDeletedEntries({ before, limit });
        const entries = await ops().deletedFiles(reader, page.entries);
        return { entries, hasMore: page.hasMore, nextBefore: page.nextBefore };
      });
    },
    restoreEntryVersionForPath(path: string, version: EntryVersion) {
      return deps.runLocalMutationWork(async () => {
        const store = deps.getStore();
        const entry = ops().requireHistoryEntry(await store.getEntryByPath(path));
        const local = prepare(store);
        const request = await ops().prepareVersion(local, entry, version);
        return deps.withRealtimeSession(session => ops().restoreVersion(restore(session, local), request));
      });
    },
    restoreDeletedEntries(entries: RestorableEntry[]) {
      return deps.runLocalMutationWork(() => {
        const local = prepare(deps.getStore());
        return deps.withRealtimeSession(session => ops().restoreDeleted(restore(session, local), entries));
      });
    },
    purgeDeletedEntries(entries: PurgeDeletedEntryPayload[]) {
      return deps.withRealtimeSession(async session =>
        ops().purgeResult(entries, (await session.purgeDeletedEntries(entries))?.results));
    },
  };
}
