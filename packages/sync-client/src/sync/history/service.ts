import type {
  DeletedEntryPageCursor,
  EntryVersion,
  EntryVersionPageCursor,
  PurgeDeletedEntryPayload,
} from "../remote/realtime/protocol";
import type {
  RestorableEntry,
  SyncDeletedEntriesPage,
  SyncDeletedEntriesPurgeResult,
  SyncDeletedEntriesRestoreResult,
  SyncEntryVersionPreview,
  SyncEntryVersionsPage,
  SyncVersionHistoryServiceDeps,
} from "./contracts";
import { listDeletedEntries, purgeDeletedEntries } from "./deleted";
import { previewEntryVersion } from "./preview";
import { restoreDeletedEntries, restoreEntryVersionForPath } from "./restore";
import { findLatestRestorableEntryVersion } from "./versions";

export class SyncVersionHistoryService {
  constructor(private readonly deps: SyncVersionHistoryServiceDeps) {}

  async listEntryVersionsForPath(
    path: string,
    before: EntryVersionPageCursor | null,
    limit: number,
  ): Promise<SyncEntryVersionsPage | null> {
    const store = this.deps.getStore();
    const entry = await store.getEntryByPath(path);
    if (!entry || entry.deleted || entry.revision <= 0) {
      return null;
    }

    return await this.deps.withRealtimeSession(async (session) => {
      const page = await session.listEntryVersions({
        entryId: entry.entryId,
        before,
        limit,
      });
      const dirty = await store.getDirtyEntryMutation(entry.entryId);
      return {
        path,
        dirty: dirty !== null,
        versions: page.versions,
        hasMore: page.hasMore,
        nextBefore: page.nextBefore,
      };
    });
  }

  async restoreEntryVersionForPath(
    path: string,
    version: EntryVersion,
  ): Promise<void> {
    return restoreEntryVersionForPath(this.deps, path, version);
  }

  async previewEntryVersionForPath(
    path: string,
    version: EntryVersion,
  ): Promise<SyncEntryVersionPreview> {
    const store = this.deps.getStore();
    const entry = await store.getEntryByPath(path);
    if (!entry || entry.deleted) {
      throw new Error("The active file is not synced.");
    }

    return await previewEntryVersion(this.deps, entry.entryId, version, path);
  }

  async listDeletedEntries(
    before: DeletedEntryPageCursor | null,
    limit: number,
  ): Promise<SyncDeletedEntriesPage> {
    return listDeletedEntries(this.deps, before, limit);
  }

  async restoreDeletedEntries(
    entries: RestorableEntry[],
  ): Promise<SyncDeletedEntriesRestoreResult> {
    return restoreDeletedEntries(this.deps, entries);
  }

  async purgeDeletedEntries(
    entries: PurgeDeletedEntryPayload[],
  ): Promise<SyncDeletedEntriesPurgeResult> {
    return purgeDeletedEntries(this.deps, entries);
  }

  async previewDeletedEntry(
    entryId: string,
    fallbackPath: string,
  ): Promise<SyncEntryVersionPreview> {
    const version = await this.deps.withRealtimeSession((session) =>
      findLatestRestorableEntryVersion(session, entryId));
    return previewEntryVersion(this.deps, entryId, version, fallbackPath);
  }
}
