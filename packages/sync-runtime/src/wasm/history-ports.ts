import type { SyncMetadataCryptoContext } from "../crypto/crypto";
import type { SyncedEntryMetadata } from "../entries";
import type { RestorableEntry } from "../history-contracts";
import type { ConnectionIO } from "./scheduler-ports";

export interface HistoryIO {
  connection: ConnectionIO;
  store(): {
    entry(path: string): Promise<(RestorableEntry & { deleted: boolean }) | null>;
    dirty(id: string): Promise<boolean>;
    reseal(cipher: string, source: SyncMetadataCryptoContext, target: SyncMetadataCryptoContext): Promise<string>;
  };
  decrypt(cipher: string, context: SyncMetadataCryptoContext): Promise<SyncedEntryMetadata>;
  download(blobId: string, hash: string | null): Promise<Uint8Array>;
  text(bytes: Uint8Array): string | null;
}
