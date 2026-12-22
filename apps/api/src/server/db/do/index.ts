import { sql } from "drizzle-orm";
import {
  blob,
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { uuidBlob, uuidCheck } from "./uuid";

export const syncAccessRevocations = sqliteTable("sync_access_revocations", {
  key: text("key").primaryKey(),
  minimumVersion: integer("minimum_version"),
  expiresAt: integer("expires_at").notNull(),
});

export const entries = sqliteTable(
  "entries",
  {
    entryId: uuidBlob("entry_id").primaryKey(),
    revision: integer("revision").notNull(),
    blobId: uuidBlob("blob_id"),
    encryptedMetadata: text("encrypted_metadata").notNull(),
    deleted: integer("deleted").notNull().default(0),
    updatedSeq: integer("updated_seq").notNull(),
    updatedAt: integer("updated_at").notNull(),
    updatedByUserId: text("updated_by_user_id").notNull(),
    updatedByLocalVaultId: uuidBlob("updated_by_local_vault_id").notNull(),
    lastMutationId: uuidBlob("last_mutation_id"),
  },
  (table) => [
    uuidCheck(table.entryId),
    uuidCheck(table.blobId),
    uuidCheck(table.updatedByLocalVaultId),
    uuidCheck(table.lastMutationId),
    index("idx_entries_updated_seq_entry_id").on(table.updatedSeq, table.entryId),
    index("idx_entries_deleted_updated")
      .on(table.updatedAt, table.entryId)
      .where(sql`${table.deleted} = 1`),
    index("idx_entries_blob_id").on(table.blobId),
  ],
);

export const entryVersions = sqliteTable(
  "entry_versions",
  {
    versionId: uuidBlob("version_id").primaryKey(),
    entryId: uuidBlob("entry_id").notNull(),
    sourceRevision: integer("source_revision").notNull(),
    opType: text("op_type").notNull(),
    blobId: uuidBlob("blob_id"),
    encryptedMetadata: text("encrypted_metadata").notNull(),
    reason: text("reason").notNull(),
    bucketStartMs: integer("bucket_start_ms"),
    capturedAt: integer("captured_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
    createdByUserId: text("created_by_user_id").notNull(),
    createdByLocalVaultId: uuidBlob("created_by_local_vault_id").notNull(),
  },
  (table) => [
    uuidCheck(table.versionId),
    uuidCheck(table.entryId),
    uuidCheck(table.blobId),
    uuidCheck(table.createdByLocalVaultId),
    index("idx_entry_versions_entry_captured_at").on(
      table.entryId,
      table.capturedAt,
      table.versionId,
    ),
    // Multiple history captures may refer to the same revision.
    index("idx_entry_versions_revision").on(
      table.entryId,
      table.sourceRevision,
      table.blobId,
      table.expiresAt,
    ),
    uniqueIndex("idx_entry_versions_auto_bucket").on(
      table.entryId,
      table.reason,
      table.bucketStartMs,
    ),
    index("idx_entry_versions_expires_at").on(table.expiresAt),
    index("idx_entry_versions_blob_expires_at").on(table.blobId, table.expiresAt),
  ],
);

export const blobs = sqliteTable(
  "blobs",
  {
    blobId: uuidBlob("blob_id").primaryKey(),
    state: text("state").notNull(),
    sizeBytes: integer("size_bytes").notNull().default(0),
    createdAt: integer("created_at").notNull(),
    lastUploadedAt: integer("last_uploaded_at").notNull(),
    deleteAfter: integer("delete_after"),
    kind: text("kind", { enum: ["whole", "block", "manifest", "page"] })
      .notNull()
      .default("whole"),
    ownerEntryId: uuidBlob("owner_entry_id"),
    cipherSha256: blob("cipher_sha256", { mode: "buffer" }),
    ioUntil: integer("io_until"),
    storageGeneration: uuidBlob("storage_generation"),
    stagedRootGeneration: uuidBlob("staged_root_generation"),
    pageMembers: integer("page_members"),
  },
  (table) => [
    uuidCheck(table.blobId),
    uuidCheck(table.ownerEntryId),
    uuidCheck(table.storageGeneration),
    uuidCheck(table.stagedRootGeneration),
    check("check_blob_kind", sql`${table.kind} IN ('whole', 'block', 'manifest', 'page')`),
    // Unknown legacy states must remain quarantined without blocking a vault upgrade.
    check(
      "check_blob_state",
      sql`${table.kind} = 'whole' OR ${table.state} IN ('staged', 'live', 'pending_delete', 'deleting')`,
    ),
    check("check_blob_owner", sql`${table.kind} = 'whole' OR ${table.ownerEntryId} IS NOT NULL`),
    check(
      "check_blob_checksum",
      sql`${table.cipherSha256} IS NULL OR
			(typeof(${table.cipherSha256}) = 'blob' AND length(${table.cipherSha256}) = 32)`,
    ),
    check(
      "check_confirmed_checksum",
      sql`${table.kind} = 'whole' OR
			${table.state} NOT IN ('live', 'pending_delete') OR ${table.cipherSha256} IS NOT NULL`,
    ),
    check(
      "check_blob_deadline",
      sql`${table.kind} = 'whole' OR
			${table.state} NOT IN ('pending_delete', 'deleting') OR
			(typeof(${table.deleteAfter}) = 'integer' AND ${table.deleteAfter} >= 0)`,
    ),
    check(
      "check_blob_io_until",
      sql`${table.ioUntil} IS NULL OR
			(typeof(${table.ioUntil}) = 'integer' AND ${table.ioUntil} >= 0)`,
    ),
    check(
      "check_blob_generation",
      sql`(${table.kind} = 'whole' AND ${table.storageGeneration} IS NULL) OR
			(${table.kind} <> 'whole' AND ${table.storageGeneration} IS NOT NULL AND
			typeof(${table.sizeBytes}) = 'integer' AND ${table.sizeBytes} >= 0)`,
    ),
    check(
      "check_staged_generation",
      sql`(${table.kind} <> 'whole' AND ${table.state} = 'staged')
			= (${table.stagedRootGeneration} IS NOT NULL)`,
    ),
    check(
      "check_page_members",
      sql`(${table.kind} = 'page' AND typeof(${table.pageMembers}) = 'integer'
			AND ${table.pageMembers} > 0) OR (${table.kind} <> 'page' AND ${table.pageMembers} IS NULL)`,
    ),
    uniqueIndex("idx_storage_generation")
      .on(table.storageGeneration)
      .where(sql`${table.storageGeneration} IS NOT NULL`),
    index("idx_blobs_pending_io")
      .on(table.ioUntil, table.blobId)
      .where(sql`${table.ioUntil} IS NOT NULL`),
    index("idx_blobs_state_delete_after").on(table.state, table.deleteAfter),
    index("idx_blobs_state_delete_after_cov")
      .on(table.state, table.deleteAfter, table.ioUntil, table.blobId)
      .where(sql`${table.state} = 'pending_delete' AND ${table.ioUntil} IS NULL`),
    index("idx_blobs_state_kind_uploaded")
      .on(table.state, table.kind, table.lastUploadedAt, table.blobId)
      .where(sql`${table.state} = 'staged' AND ${table.kind} = 'whole'`),
  ],
);

export const coordinatorState = sqliteTable(
  "coordinator_state",
  {
    id: integer("id").primaryKey(),
    vaultId: uuidBlob("vault_id").notNull(),
    currentCursor: integer("current_cursor").notNull().default(0),
    storageUsedBytes: integer("storage_used_bytes").notNull().default(0),
    storageLimitBytes: integer("storage_limit_bytes").notNull(),
    versionHistoryRetentionDays: integer("version_history_retention_days").notNull().default(1),
    lastCommitAt: integer("last_commit_at"),
    lastGcAt: integer("last_gc_at"),
    syncPausedAt: integer("sync_paused_at"),
    syncPauseReason: text("sync_pause_reason"),
    usageEpoch: integer("usage_epoch").notNull().default(0),
    // NULL until the first health snapshot initializes both counters and
    // their triggers. Reset both when rebuilding entries or blobs.
    entryCount: integer("entry_count"),
    liveBlobCount: integer("live_blob_count"),
  },
  (table) => [
    uuidCheck(table.vaultId),
    check(
      "check_usage_epoch",
      sql`typeof(${table.usageEpoch}) = 'integer' AND ${table.usageEpoch} >= 0`,
    ),
  ],
);

export const maintenanceJobs = sqliteTable(
  "maintenance_jobs",
  {
    key: text("key").primaryKey(),
    dueAt: integer("due_at").notNull(),
    retryCount: integer("retry_count").notNull().default(0),
    lastError: text("last_error"),
    lastErrorAt: integer("last_error_at"),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [index("idx_maintenance_jobs_due_at").on(table.dueAt)],
);

export const localVaultConnections = sqliteTable(
  "local_vault_connections",
  {
    userId: text("user_id").notNull(),
    localVaultId: uuidBlob("local_vault_id").notNull(),
    lastConnectedAt: integer("last_connected_at").notNull(),
  },
  (table) => [
    uuidCheck(table.localVaultId),
    primaryKey({ columns: [table.userId, table.localVaultId] }),
    index("idx_local_vault_connections_last_connected_at").on(table.lastConnectedAt),
  ],
);

// Preserve STRICT and WITHOUT ROWID from 0010 in future table rebuilds.
// Replay batches order the forward scan. The reverse index enforces one edge
// per parent/child even if a retry puts the child in a different batch.
export const objectMembers = sqliteTable(
  "object_members",
  {
    parentId: uuidBlob("parent_id")
      .notNull()
      .references(() => blobs.blobId),
    childId: uuidBlob("child_id")
      .notNull()
      .references(() => blobs.blobId),
    declarationBatch: integer("declaration_batch").notNull(),
    createdHere: integer("created_here", { mode: "boolean" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.parentId, table.declarationBatch, table.childId] }),
    uniqueIndex("idx_members_child").on(table.childId, table.parentId),
    check("check_distinct_endpoints", sql`${table.parentId} <> ${table.childId}`),
    check("check_declaration_batch", sql`${table.declarationBatch} >= 0`),
    check("check_created_here", sql`${table.createdHere} IN (0, 1)`),
  ],
);

// Expired sessions can outlive the blob. Only active sessions pin a root.
export const transfers = sqliteTable(
  "transfers",
  {
    transferId: uuidBlob("transfer_id").primaryKey(),
    direction: text("direction", { enum: ["upload", "read"] }).notNull(),
    userId: text("user_id").notNull(),
    localVaultId: uuidBlob("local_vault_id").notNull(),
    entryId: uuidBlob("entry_id").notNull(),
    rootId: uuidBlob("root_id").notNull(),
    mutationId: uuidBlob("mutation_id"),
    baseRevision: integer("base_revision"),
    requestHash: blob("request_hash", { mode: "buffer" }),
    phase: text("phase", { enum: ["open", "sealed", "committed", "closed"] }).notNull(),
    expiresAt: integer("expires_at").notNull(),
    memberKind: text("member_kind", { enum: ["block", "page"] }),
    expectedMembers: integer("expected_members"),
    declaredMembers: integer("declared_members").notNull().default(0),
    missingCount: integer("missing_count").notNull().default(0),
  },
  (table) => [
    uuidCheck(table.transferId),
    uuidCheck(table.localVaultId),
    uuidCheck(table.entryId),
    uuidCheck(table.rootId),
    uuidCheck(table.mutationId),
    check("check_transfer_direction", sql`${table.direction} IN ('upload', 'read')`),
    check("check_transfer_phase", sql`${table.phase} IN ('open', 'sealed', 'committed', 'closed')`),
    check("check_member_kind", sql`${table.memberKind} IN ('block', 'page')`),
    check("check_transfer_hash", sql`length(${table.requestHash}) = 32`),
    check(
      "check_upload_identity",
      sql`${table.direction} <> 'upload' OR
		(${table.mutationId} IS NOT NULL AND ${table.requestHash} IS NOT NULL AND
		${table.baseRevision} IS NOT NULL AND ${table.baseRevision} >= 0)`,
    ),
    check(
      "check_upload_members",
      sql`${table.direction} <> 'upload' OR
		(${table.expectedMembers} IS NOT NULL AND ${table.declaredMembers} <= ${table.expectedMembers} AND
		((${table.memberKind} IS NULL AND ${table.expectedMembers} = 0) OR
		 (${table.memberKind} IS NOT NULL AND ${table.expectedMembers} > 0)))`,
    ),
    check(
      "check_transfer_counters",
      sql`${table.expiresAt} >= 0 AND
		${table.declaredMembers} >= 0 AND ${table.missingCount} >= 0`,
    ),
    check(
      "check_sealed_upload",
      sql`${table.direction} <> 'upload' OR
		${table.phase} NOT IN ('sealed', 'committed') OR
		(${table.declaredMembers} = ${table.expectedMembers} AND ${table.missingCount} = 0)`,
    ),
    index("idx_transfer_ttl").on(table.phase, table.expiresAt, table.transferId),
    // The unique writer index already covers upload pins. Only downloads
    // need a separate root lookup, even when many readers share a revision.
    index("idx_read_transfer_root")
      .on(table.rootId, table.expiresAt)
      .where(sql`${table.direction} = 'read' AND ${table.phase} IN ('open', 'sealed')`),
    uniqueIndex("idx_one_writer")
      .on(table.rootId)
      .where(sql`${table.direction} = 'upload' AND ${table.phase} IN ('open', 'sealed')`),
    uniqueIndex("idx_active_upload_mutation")
      .on(table.localVaultId, table.mutationId)
      .where(sql`${table.direction} = 'upload' AND ${table.phase} IN ('open', 'sealed')`),
  ],
);

export const mutationReceipts = sqliteTable(
  "mutation_receipts",
  {
    localVaultId: uuidBlob("local_vault_id").notNull(),
    mutationId: uuidBlob("mutation_id").notNull(),
    userId: text("user_id").notNull(),
    entryId: uuidBlob("entry_id").notNull(),
    requestHash: blob("request_hash", { mode: "buffer" }).notNull(),
    uploadRequestHash: blob("upload_request_hash", { mode: "buffer" }),
    restoreSourceRevision: integer("restore_source_revision"),
    revision: integer("revision").notNull(),
    cursor: integer("cursor").notNull(),
    expiresAt: integer("expires_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.localVaultId, table.mutationId] }),
    uuidCheck(table.localVaultId),
    uuidCheck(table.mutationId),
    uuidCheck(table.entryId),
    check("check_receipt_hash", sql`length(${table.requestHash}) = 32`),
    check("check_receipt_upload_hash", sql`length(${table.uploadRequestHash}) = 32`),
    check("check_restore_revision", sql`${table.restoreSourceRevision} > 0`),
    check(
      "check_receipt_result",
      sql`${table.revision} > 0 AND ${table.cursor} > 0 AND ${table.expiresAt} >= 0`,
    ),
    index("idx_receipt_expiry").on(table.expiresAt),
  ],
);
