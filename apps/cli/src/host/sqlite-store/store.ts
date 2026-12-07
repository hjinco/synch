import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

import {
  type BlobRecord,
  type EntryRecord,
  toBlobRecord,
  toCachedBlobRow,
} from "@synch/sync-runtime/store/entry-record";

import type {
  CachedSyncBlobRow,
  EntryLookup,
  EntryReads,
  SyncConnection,
  SyncProgressCounts,
  SyncStore,
  JournalBlob,
  PullWriteIntent,
  TextMergeJournal,
} from "@synch/sync-runtime/store";
import { EntryStore } from "@synch/sync-runtime/store";
import { SQLITE_STORE_SCHEMA } from "./schema";


const ENTRY_COLUMNS = [
  "entry_id",
  "remote_known",
  "remote_path",
  "remote_revision",
  "remote_blob_id",
  "remote_hash",
  "remote_deleted",
  "remote_updated_at",
  "base_path",
  "base_revision",
  "base_blob_id",
  "base_hash",
  "base_deleted",
  "local_known",
  "local_path",
  "local_blob_id",
  "local_hash",
  "local_deleted",
  "local_updated_at",
  "local_mtime",
  "local_size",
  "dirty",
  "pending_mutation_id",
  "pending_op",
  "pending_status",
  "pending_blocked_reason",
  "pending_blocked_encrypted_size_bytes",
  "pending_blocked_max_file_size_bytes",
  "pending_base_revision",
  "pending_base_blob_id",
  "pending_base_hash",
  "pending_blob_id",
  "pending_hash",
  "pending_encrypted_metadata",
  "pending_created_at",
  "remote_path_key",
  "local_path_key",
] as const;

// Upsert keyed on entry_id only. INSERT OR REPLACE would also resolve
// remote_path_key/local_path_key unique-index conflicts by silently deleting
// the other entry's row (possibly holding a pending mutation); this form
// raises instead, matching the Dexie adapter's ConstraintError behavior.
const PUT_ENTRY_SQL = `INSERT INTO entries (${ENTRY_COLUMNS.join(", ")}) VALUES (${ENTRY_COLUMNS.map(() => "?").join(", ")})
  ON CONFLICT(entry_id) DO UPDATE SET ${ENTRY_COLUMNS.filter((column) => column !== "entry_id")
    .map((column) => `${column} = excluded.${column}`)
    .join(", ")}`;

export class SqliteSyncStore extends EntryStore implements SyncStore {
  private readonly statements = new Map<string, StatementSync>();
  private transactionDepth = 0;

  private constructor(
    private readonly db: DatabaseSync,
    private readonly localVaultId: string,
  ) {
    super();
  }

  static open(dbPath: string): SqliteSyncStore {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec(SQLITE_STORE_SCHEMA);

    const existing = db
      .prepare("SELECT local_vault_id FROM metadata WHERE id = 'sync'")
      .get() as { local_vault_id: string } | undefined;
    let localVaultId = existing?.local_vault_id ?? "";
    if (!localVaultId) {
      localVaultId = crypto.randomUUID();
      db.prepare(
        "INSERT INTO metadata (id, local_vault_id, remote_vault_id, last_pulled_cursor) VALUES ('sync', ?, NULL, 0)",
      ).run(localVaultId);
    }

    return new SqliteSyncStore(db, localVaultId);
  }

  readonly textMerges: TextMergeJournal = {
    get: async (id) => {
      const row = this.prepare("SELECT intent FROM text_merges WHERE entry_id = ?").get(id);
      return row ? JSON.parse(String(row.intent)) as PullWriteIntent : undefined;
    },
    listEntryIds: async () => this.prepare("SELECT entry_id FROM text_merges").all()
      .map((row) => String(row.entry_id)),
    put: async (intent) => {
      this.prepare("INSERT INTO text_merges (entry_id, intent) VALUES (?, ?) ON CONFLICT(entry_id) DO UPDATE SET intent = excluded.intent")
        .run(intent.entryId, serializeIntent(intent));
    },
    remove: async (id) => { this.prepare("DELETE FROM text_merges WHERE entry_id = ?").run(id); },
  };

  async readLocalVaultId(): Promise<string> {
    return this.localVaultId;
  }

  async readSyncConnection(): Promise<SyncConnection | null> {
    const metadata = this.readMetadata();
    const remoteVaultId = metadata.remoteVaultId?.trim() ?? "";
    if (!remoteVaultId) {
      return null;
    }

    return {
      localVaultId: this.localVaultId,
      remoteVaultId,
      lastPulledCursor: metadata.lastPulledCursor,
    };
  }

  async writeSyncConnection(connection: SyncConnection): Promise<void> {
    const localVaultId = connection.localVaultId.trim();
    const remoteVaultId = connection.remoteVaultId.trim();
    if (!localVaultId || !remoteVaultId) {
      throw new Error("Local and remote vault IDs are required.");
    }
    if (localVaultId !== this.localVaultId) {
      throw new Error("Local sync store belongs to a different local vault.");
    }

    this.prepare(
      "UPDATE metadata SET remote_vault_id = ?, last_pulled_cursor = ? WHERE id = 'sync'",
    ).run(remoteVaultId, connection.lastPulledCursor);
  }

  async countSyncProgress(): Promise<SyncProgressCounts> {
    const row = this.prepare(
      `SELECT
         COALESCE(SUM(has_pending OR NOT deleted), 0) AS total_entries,
         COALESCE(SUM((NOT has_pending) AND (NOT deleted) AND remote_completed), 0) AS completed_entries
       FROM (
         SELECT
           (dirty = 1
             AND pending_mutation_id IS NOT NULL
             AND pending_op IS NOT NULL
             AND pending_status IS NOT NULL
             AND pending_base_revision IS NOT NULL
             AND pending_encrypted_metadata IS NOT NULL
             AND pending_created_at IS NOT NULL) AS has_pending,
           CASE
             WHEN local_known = 1 THEN local_deleted
             WHEN remote_known = 1 THEN remote_deleted
             ELSE 1
           END AS deleted,
           (remote_known = 1 AND remote_revision > 0) AS remote_completed
         FROM entries
       )`,
    ).get() as { total_entries: number; completed_entries: number };

    return {
      completedEntries: row.completed_entries,
      totalEntries: row.total_entries,
    };
  }

  async getCursor(): Promise<number> {
    return this.readMetadata().lastPulledCursor;
  }

  async setCursor(cursor: number): Promise<void> {
    const connection = await this.readSyncConnection();
    if (!connection) {
      throw new Error("Sync connection is not initialized.");
    }

    this.prepare(
      "UPDATE metadata SET last_pulled_cursor = ? WHERE id = 'sync'",
    ).run(cursor);
  }

  async getBlob(blobId: string): Promise<CachedSyncBlobRow | null> {
    const record = this.getBlobRecord(blobId);
    return record ? toCachedBlobRow(record) : null;
  }

  async putBlob(blob: CachedSyncBlobRow): Promise<void> {
    this.putBlobRecord(toBlobRecord(blob));
  }

  async close(): Promise<void> {
    this.db.close();
  }

  private readMetadata(): { remoteVaultId: string | null; lastPulledCursor: number } {
    const row = this.prepare(
      "SELECT remote_vault_id, last_pulled_cursor FROM metadata WHERE id = 'sync'",
    ).get() as
      | { remote_vault_id: string | null; last_pulled_cursor: number }
      | undefined;
    return {
      remoteVaultId: row?.remote_vault_id ?? null,
      lastPulledCursor: row?.last_pulled_cursor ?? 0,
    };
  }

  private putEntry(entry: EntryRecord): void {
    this.prepare(PUT_ENTRY_SQL).run(...toSqlValues(entry));
  }

  private deleteEntryRecord(entryId: string): void {
    this.prepare("DELETE FROM entries WHERE entry_id = ?").run(entryId);
  }

  private getBlobRecord(blobId: string): BlobRecord | null {
    const row = this.prepare("SELECT * FROM blobs WHERE blob_id = ?").get(
      blobId,
    ) as
      | {
          blob_id: string;
          hash: string | null;
          encrypted_bytes: Uint8Array;
          role: string;
          ref_entry_id: string | null;
          cached_at: number;
        }
      | undefined;
    if (!row) {
      return null;
    }

    return {
      blobId: row.blob_id,
      hash: row.hash,
      encryptedBytes: new Uint8Array(row.encrypted_bytes),
      role: row.role as BlobRecord["role"],
      refEntryId: row.ref_entry_id,
      cachedAt: row.cached_at,
    };
  }

  private putBlobRecord(blob: BlobRecord): void {
    this.prepare(
      "INSERT OR REPLACE INTO blobs (blob_id, hash, encrypted_bytes, role, ref_entry_id, cached_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(
      blob.blobId,
      blob.hash,
      blob.encryptedBytes,
      blob.role,
      blob.refEntryId,
      blob.cachedAt,
    );
  }

  private inTransaction<T>(work: () => T): T {
    if (this.transactionDepth > 0) {
      return work();
    }

    this.db.exec("BEGIN IMMEDIATE");
    this.transactionDepth += 1;
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    } finally {
      this.transactionDepth -= 1;
    }
  }

  private prepare(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }

    return statement;
  }

  async readEntries(lookups: EntryLookup[]): Promise<EntryRecord[][]> {
    return lookups.map((lookup) => this.lookup(lookup));
  }

  async transactEntries(reads: EntryReads, decide: Parameters<SyncStore["transactEntries"]>[1]): Promise<boolean> {
    return this.inTransaction(() => {
      const hash = this.prepare("SELECT hash FROM blobs WHERE blob_id = ?");
      const writes = decide(
        reads.entries.map((lookup) => this.lookup(lookup)),
        reads.blobs.map((id) => (hash.get(id) as { hash: string | null } | undefined)?.hash ?? null),
      );
      if (!writes) return false;
      for (const id of writes.remove) this.deleteEntryRecord(id);
      for (const row of writes.put) this.putEntry(row);
      for (const blob of writes.blobs) this.putBlobRecord(blob);
      return true;
    });
  }

  private lookup(lookup: EntryLookup): EntryRecord[] {
    const rows = (sql: string, ...values: Array<string | number>) =>
      (this.prepare(sql).all(...values) as unknown as SqlEntryRow[]).map(fromSqlRow);
    if (lookup === "all") return rows("SELECT * FROM entries");
    if ("id" in lookup) return rows("SELECT * FROM entries WHERE entry_id = ?", lookup.id);
    if ("localPath" in lookup) return rows("SELECT * FROM entries WHERE local_path_key = ?", lookup.localPath);
    if ("remotePath" in lookup) return rows("SELECT * FROM entries WHERE remote_path_key = ?", lookup.remotePath);
    if ("mutationId" in lookup) {
      return rows("SELECT * FROM entries WHERE pending_mutation_id = ? LIMIT 1", lookup.mutationId);
    }
    if ("blocked" in lookup) {
      return rows("SELECT * FROM entries WHERE pending_status = 'blocked' AND pending_blocked_reason = ?", lookup.blocked);
    }
    const { limit, exclude } = lookup.pending;
    const sql = `SELECT * FROM entries
       WHERE pending_status = 'pending'${exclude.length ? ` AND entry_id NOT IN (${exclude.map(() => "?").join(",")})` : ""}
       ORDER BY pending_created_at ASC, entry_id ASC${limit === null ? "" : " LIMIT ?"}`;
    return rows(sql, ...exclude, ...(limit === null ? [] : [limit]));
  }
}

interface SqlEntryRow {
  entry_id: string;
  remote_known: number;
  remote_path: string | null;
  remote_revision: number;
  remote_blob_id: string | null;
  remote_hash: string | null;
  remote_deleted: number;
  remote_updated_at: number;
  base_path: string | null;
  base_revision: number;
  base_blob_id: string | null;
  base_hash: string | null;
  base_deleted: number;
  local_known: number;
  local_path: string | null;
  local_blob_id: string | null;
  local_hash: string | null;
  local_deleted: number;
  local_updated_at: number;
  local_mtime: number | null;
  local_size: number | null;
  dirty: number;
  pending_mutation_id: string | null;
  pending_op: string | null;
  pending_status: string | null;
  pending_blocked_reason: string | null;
  pending_blocked_encrypted_size_bytes: number | null;
  pending_blocked_max_file_size_bytes: number | null;
  pending_base_revision: number | null;
  pending_base_blob_id: string | null;
  pending_base_hash: string | null;
  pending_blob_id: string | null;
  pending_hash: string | null;
  pending_encrypted_metadata: string | null;
  pending_created_at: number | null;
  remote_path_key: string | null;
  local_path_key: string | null;
}

function fromSqlRow(row: SqlEntryRow): EntryRecord {
  return {
    entryId: row.entry_id,
    remoteKnown: row.remote_known === 1,
    remotePath: row.remote_path,
    remoteRevision: row.remote_revision,
    remoteBlobId: row.remote_blob_id,
    remoteHash: row.remote_hash,
    remoteDeleted: row.remote_deleted === 1,
    remoteUpdatedAt: row.remote_updated_at,
    basePath: row.base_path,
    baseRevision: row.base_revision,
    baseBlobId: row.base_blob_id,
    baseHash: row.base_hash,
    baseDeleted: row.base_deleted === 1,
    localKnown: row.local_known === 1,
    localPath: row.local_path,
    localBlobId: row.local_blob_id,
    localHash: row.local_hash,
    localDeleted: row.local_deleted === 1,
    localUpdatedAt: row.local_updated_at,
    localMtime: row.local_mtime,
    localSize: row.local_size,
    dirty: row.dirty === 1,
    pendingMutationId: row.pending_mutation_id,
    pendingOp: row.pending_op as EntryRecord["pendingOp"],
    pendingStatus: row.pending_status as EntryRecord["pendingStatus"],
    pendingBlockedReason:
      row.pending_blocked_reason as EntryRecord["pendingBlockedReason"],
    pendingBlockedEncryptedSizeBytes: row.pending_blocked_encrypted_size_bytes,
    pendingBlockedMaxFileSizeBytes: row.pending_blocked_max_file_size_bytes,
    pendingBaseRevision: row.pending_base_revision,
    pendingBaseBlobId: row.pending_base_blob_id,
    pendingBaseHash: row.pending_base_hash,
    pendingBlobId: row.pending_blob_id,
    pendingHash: row.pending_hash,
    pendingEncryptedMetadata: row.pending_encrypted_metadata,
    pendingCreatedAt: row.pending_created_at,
    remotePathKey: row.remote_path_key,
    localPathKey: row.local_path_key,
  };
}

function toSqlValues(entry: EntryRecord): Array<string | number | null> {
  return [
    entry.entryId,
    entry.remoteKnown ? 1 : 0,
    entry.remotePath,
    entry.remoteRevision,
    entry.remoteBlobId,
    entry.remoteHash,
    entry.remoteDeleted ? 1 : 0,
    entry.remoteUpdatedAt,
    entry.basePath,
    entry.baseRevision,
    entry.baseBlobId,
    entry.baseHash,
    entry.baseDeleted ? 1 : 0,
    entry.localKnown ? 1 : 0,
    entry.localPath,
    entry.localBlobId,
    entry.localHash,
    entry.localDeleted ? 1 : 0,
    entry.localUpdatedAt,
    entry.localMtime,
    entry.localSize,
    entry.dirty ? 1 : 0,
    entry.pendingMutationId,
    entry.pendingOp,
    entry.pendingStatus,
    entry.pendingBlockedReason,
    entry.pendingBlockedEncryptedSizeBytes,
    entry.pendingBlockedMaxFileSizeBytes,
    entry.pendingBaseRevision,
    entry.pendingBaseBlobId,
    entry.pendingBaseHash,
    entry.pendingBlobId,
    entry.pendingHash,
    entry.pendingEncryptedMetadata,
    entry.pendingCreatedAt,
    entry.remotePathKey ?? null,
    entry.localPathKey ?? null,
  ];
}

// SQLite stores journals as JSON. Preserve the existing on-disk Base64 format.
function serializeIntent(intent: PullWriteIntent): string {
  if (intent.kind !== "download") return JSON.stringify(intent);
  const encode = (blob: JournalBlob) => {
    const bytes = blob.ciphertext;
    if (bytes === undefined || typeof bytes === "string") return blob;
    return { ...blob, ciphertext: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64") };
  };
  return JSON.stringify({ ...intent, source: intent.source && encode(intent.source), target: encode(intent.target) });
}
