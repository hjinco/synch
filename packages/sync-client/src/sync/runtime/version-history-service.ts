import type { SyncContentRuntimeDeps } from "../content/content-runtime";
import { decryptSyncBlob, decryptSyncMetadata, encryptSyncMetadata } from "../crypto/crypto";
import type { SyncTokenResponse } from "../remote/client";
import type { SyncBlobClient } from "../remote/blob-client";
import type {
  DeletedEntryPageCursor,
  EntryVersion,
  EntryVersionPageCursor,
  PurgeDeletedEntryPayload,
  RestoreEntryVersionPayload,
  SyncRealtimeSession,
} from "../remote/realtime-client";
import type {
  SyncEntryStore,
  SyncMutationStore,
} from "../store/ports";

const VERSION_RESTORE_PAGE_SIZE = 25;
const VERSION_PREVIEW_UNAVAILABLE_MESSAGE = "This version has no previewable content.";

export interface SyncVersionHistoryServiceDeps extends SyncContentRuntimeDeps {
  getSyncToken: () => Promise<SyncTokenResponse>;
  getStore: () => SyncVersionHistoryStore;
  getRemoteVaultKey: () => Uint8Array;
  blobClient: Pick<SyncBlobClient, "downloadBlob">;
  withRealtimeSession: <T>(
    work: (session: SyncRealtimeSession) => Promise<T>,
  ) => Promise<T>;
  runLocalMutationWork: <T>(work: () => Promise<T>) => Promise<T>;
  pullOnce: (session: SyncRealtimeSession) => Promise<void>;
}

export interface SyncVersionHistoryStore
  extends Pick<
      SyncEntryStore,
      "getEntryByPath"
    >,
    Pick<SyncMutationStore, "getDirtyEntryMutation"> {}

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
    await this.deps.runLocalMutationWork(async () => {
      const store = this.deps.getStore();
      const entry = await store.getEntryByPath(path);
      if (!entry || entry.deleted) {
        throw new Error("The active file is not synced.");
      }
      const dirty = await store.getDirtyEntryMutation(entry.entryId);
      if (dirty) {
        throw new Error("Sync local changes before restoring version history.");
      }

      const payload = await this.createRestoreEntryVersionPayload(entry, version);
      await this.deps.withRealtimeSession(async (session) => {
        await session.restoreEntryVersion(payload);
        await this.deps.pullOnce(session);
      });
    });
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

    return await this.previewEntryVersion(entry.entryId, version, path);
  }

  async listDeletedEntries(
    before: DeletedEntryPageCursor | null,
    limit: number,
  ): Promise<SyncDeletedEntriesPage> {
    return await this.deps.withRealtimeSession(async (session) => {
      const page = await session.listDeletedEntries({ before, limit });
      const entries: SyncDeletedEntry[] = [];
      for (const entry of page.entries) {
        const metadata = await decryptSyncMetadata(
          this.deps.getRemoteVaultKey(),
          entry.encryptedMetadata,
          {
            entryId: entry.entryId,
            revision: entry.revision,
            op: "delete",
            blobId: null,
          },
        );
        entries.push({
          entryId: entry.entryId,
          path: metadata.path,
          revision: entry.revision,
          deletedAt: entry.deletedAt,
        });
      }
      return {
        entries,
        hasMore: page.hasMore,
        nextBefore: page.nextBefore,
      };
    });
  }

  async restoreDeletedEntries(
    entries: RestorableEntry[],
  ): Promise<SyncDeletedEntriesRestoreResult> {
    return await this.deps.runLocalMutationWork(async () => {
      const store = this.deps.getStore();
      const failures: SyncDeletedEntryRestoreFailure[] = [];
      const payloads: RestoreEntryVersionPayload[] = [];

      await this.deps.withRealtimeSession(async (session) => {
        for (const entry of entries) {
          const dirty = await store.getDirtyEntryMutation(entry.entryId);
          if (dirty) {
            failures.push({
              entryId: entry.entryId,
              message: "Sync local changes before restoring this deleted file.",
            });
            continue;
          }

          const version = await this.findLatestRestorableEntryVersion(
            session,
            entry.entryId,
          );
          if (!version) {
            failures.push({
              entryId: entry.entryId,
              message: "No restorable version exists for this deleted file.",
            });
            continue;
          }

          try {
            payloads.push(await this.createRestoreEntryVersionPayload(entry, version));
          } catch (error) {
            failures.push({
              entryId: entry.entryId,
              message: toRestoreFailureMessage(error),
            });
          }
        }

        if (payloads.length === 0) {
          return;
        }

        const restored = await session.restoreEntryVersions(payloads);
        const accepted = restored.results.filter(
          (result) => result.status === "accepted",
        );
        for (const rejected of restored.results) {
          if (rejected.status === "rejected") {
            failures.push({
              entryId: rejected.entryId,
              message: rejected.message,
            });
          }
        }

        if (accepted.length > 0) {
          await this.deps.pullOnce(session);
        }
      });

      return {
        restored: entries.length - failures.length,
        failures,
      };
    });
  }

  async purgeDeletedEntries(
    entries: PurgeDeletedEntryPayload[],
  ): Promise<SyncDeletedEntriesPurgeResult> {
    return await this.deps.withRealtimeSession(async (session) => {
      const purged = await session.purgeDeletedEntries(entries);
      return {
        purged: purged.results.filter((result) => result.status === "accepted").length,
        failures: purged.results.flatMap((result) =>
          result.status === "rejected"
            ? [
                {
                  entryId: result.entryId,
                  message: result.message,
                },
              ]
            : [],
        ),
      };
    });
  }

  async previewDeletedEntry(
    entryId: string,
    fallbackPath: string,
  ): Promise<SyncEntryVersionPreview> {
    const version = await this.deps.withRealtimeSession((session) =>
      this.findLatestRestorableEntryVersion(session, entryId));
    return this.previewEntryVersion(entryId, version, fallbackPath);
  }

  private async findLatestRestorableEntryVersion(
    session: Pick<SyncRealtimeSession, "listEntryVersions">,
    entryId: string,
  ): Promise<EntryVersion | null> {
    let before: EntryVersionPageCursor | null = null;

    do {
      const page = await session.listEntryVersions({
        entryId,
        before,
        limit: VERSION_RESTORE_PAGE_SIZE,
      });
      const version = page.versions.find(
        (candidate) => candidate.op === "upsert" && candidate.blobId,
      );
      if (version) {
        return version;
      }
      before = page.nextBefore;
    } while (before);

    return null;
  }

  private decryptVersionMetadata(entryId: string, version: EntryVersion) {
    return decryptSyncMetadata(this.deps.getRemoteVaultKey(), version.encryptedMetadata, {
      entryId,
      revision: version.sourceRevision,
      op: version.op,
      blobId: version.blobId,
    });
  }

  private async createRestoreEntryVersionPayload(
    entry: RestorableEntry,
    version: EntryVersion,
  ): Promise<RestoreEntryVersionPayload> {
    const metadata = await this.decryptVersionMetadata(entry.entryId, version);
    const encryptedMetadata = await encryptSyncMetadata(
      this.deps.getRemoteVaultKey(),
      metadata,
      {
        entryId: entry.entryId,
        revision: entry.revision + 1,
        op: version.op,
        blobId: version.blobId,
      },
    );
    return {
      entryId: entry.entryId,
      versionId: version.versionId,
      baseRevision: entry.revision,
      op: version.op,
      blobId: version.blobId,
      encryptedMetadata,
    };
  }

  private async previewEntryVersion(
    entryId: string,
    version: EntryVersion | null,
    fallbackPath: string,
  ): Promise<SyncEntryVersionPreview> {
    if (version?.op !== "upsert" || !version.blobId) {
      return {
        status: "unavailable",
        path: fallbackPath,
        reason: version?.reason ?? null,
        capturedAt: version?.capturedAt ?? null,
        message: VERSION_PREVIEW_UNAVAILABLE_MESSAGE,
      };
    }

    const metadata = await this.decryptVersionMetadata(entryId, version);
    const token = await this.deps.getSyncToken();
    const encryptedBytes = await this.deps.blobClient.downloadBlob(
      token.vaultId,
      version.blobId,
    );
    const plaintext = await decryptSyncBlob(
      this.deps.getRemoteVaultKey(),
      encryptedBytes,
      { blobId: version.blobId },
    );
    const { bytes, hash } = await this.deps.contentRuntime.hashAndReturnBytes(plaintext);
    if (metadata.hash !== hash) {
      throw new Error("Version preview hash does not match metadata.");
    }

    const details = { path: metadata.path, reason: version.reason, capturedAt: version.capturedAt };
    const mimeType = detectPreviewImageMimeType(bytes);
    if (mimeType) return { ...details, status: "image", mimeType, bytes };

    const text = decodeUtf8Text(bytes);
    if (text === null) {
      return { ...details, status: "unavailable", message: "This version is not a UTF-8 text file." };
    }
    return { ...details, status: "text", text };
  }
}

export interface SyncEntryVersionsPage {
  path: string;
  dirty: boolean;
  versions: EntryVersion[];
  hasMore: boolean;
  nextBefore: EntryVersionPageCursor | null;
}

export interface SyncDeletedEntriesPage {
  entries: SyncDeletedEntry[];
  hasMore: boolean;
  nextBefore: DeletedEntryPageCursor | null;
}

export interface SyncDeletedEntry {
  entryId: string;
  path: string;
  revision: number;
  deletedAt: number;
}

export interface SyncDeletedEntriesRestoreResult {
  restored: number;
  failures: SyncDeletedEntryRestoreFailure[];
}

export interface SyncDeletedEntryRestoreFailure {
  entryId: string;
  message: string;
}

export interface SyncDeletedEntriesPurgeResult {
  purged: number;
  failures: SyncDeletedEntryPurgeFailure[];
}

export interface SyncDeletedEntryPurgeFailure {
  entryId: string;
  message: string;
}

type RestorableEntry = {
  entryId: string;
  revision: number;
};

function toRestoreFailureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export type SyncEntryVersionPreview =
  | {
      status: "text";
      path: string;
      reason: EntryVersion["reason"];
      capturedAt: number;
      text: string;
    }
  | {
      status: "image";
      path: string;
      reason: EntryVersion["reason"];
      capturedAt: number;
      mimeType: string;
      bytes: Uint8Array;
    }
  | {
      status: "unavailable";
      path: string;
      reason: EntryVersion["reason"] | null;
      capturedAt: number | null;
      message: string;
    };

function decodeUtf8Text(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function detectPreviewImageMimeType(bytes: Uint8Array): string | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }

  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }

  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }

  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }

  if (
    bytes.length >= 12 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70 &&
    bytes[8] === 0x61 &&
    bytes[9] === 0x76 &&
    bytes[10] === 0x69 &&
    bytes[11] === 0x66
  ) {
    return "image/avif";
  }

  return null;
}
