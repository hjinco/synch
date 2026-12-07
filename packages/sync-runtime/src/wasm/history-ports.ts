import type { SyncMetadataCryptoContext } from "../crypto/crypto";
import type { SyncedEntryMetadata } from "../entries";
import type {
  EntryVersion, EntryVersionPageCursor, EntryVersionsResponse, EntryVersionRestoredResponse,
  RestoreEntryVersionBatchResult, RestoreEntryVersionPayload, RestorableEntry, SyncEntryVersionPreview,
} from "../history-contracts";

export type Active = RestorableEntry & { deleted: boolean };
export type Prepared = { payload: RestoreEntryVersionPayload; sourceRevision: number };
export type Preview = Extract<SyncEntryVersionPreview, { status: "unavailable" }> |
  { status: "download"; path: string; reason: EntryVersion["reason"]; capturedAt: number; blobId: string; hash: string | null };

export interface Reader {
  decrypt(cipher: string, context: SyncMetadataCryptoContext): Promise<SyncedEntryMetadata>;
}
export interface Versions {
  list(id: string, before: EntryVersionPageCursor | null, limit: number): Promise<EntryVersionsResponse>;
}
export interface Prepare {
  dirty(id: string): Promise<boolean>;
  reseal(cipher: string, source: SyncMetadataCryptoContext, target: SyncMetadataCryptoContext): Promise<string>;
}
export interface Restore extends Versions, Prepare {
  one(payload: RestoreEntryVersionPayload): Promise<EntryVersionRestoredResponse>;
  batch(payloads: RestoreEntryVersionPayload[]): Promise<RestoreEntryVersionBatchResult[]>;
  pull(): Promise<void>;
  recover(): Promise<void>;
}
