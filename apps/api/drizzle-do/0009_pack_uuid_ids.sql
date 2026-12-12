-- Match z.uuid().lowercase(), including Nil and Max. Invalid text must hit
-- a CHECK constraint, even when unhex() returns NULL for a nullable column.
-- Rebuild one table at a time inside the migrator transaction.
-- Release secondary index pages for reuse by the copies. The migration
-- transaction restores the old indexes if a copy or uniqueness check fails.
DROP INDEX `idx_blobs_state_delete_after`;--> statement-breakpoint
DROP INDEX `idx_entries_updated_seq_entry_id`;--> statement-breakpoint
DROP INDEX `idx_entries_blob_id`;--> statement-breakpoint
DROP INDEX `idx_entry_versions_entry_captured_at`;--> statement-breakpoint
DROP INDEX `idx_entry_versions_auto_bucket`;--> statement-breakpoint
DROP INDEX `idx_entry_versions_expires_at`;--> statement-breakpoint
DROP INDEX `idx_entry_versions_blob_expires_at`;--> statement-breakpoint
CREATE TABLE `__new_blobs` (
	`blob_id` blob PRIMARY KEY NOT NULL,
	`state` text NOT NULL,
	`size_bytes` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`last_uploaded_at` integer NOT NULL,
	`delete_after` integer,
	CONSTRAINT "check_blob_id_uuid" CHECK(typeof("blob_id") = 'blob' AND length("blob_id") = 16)
);
--> statement-breakpoint
INSERT INTO `__new_blobs`("blob_id", "state", "size_bytes", "created_at", "last_uploaded_at", "delete_after")
SELECT
	CASE WHEN length(CAST(blob_id AS BLOB)) = 36
		AND lower(blob_id) = blob_id
		AND (blob_id GLOB '????????-????-[1-8]???-[89ab]???-????????????'
			OR blob_id IN ('00000000-0000-0000-0000-000000000000', 'ffffffff-ffff-ffff-ffff-ffffffffffff'))
		THEN coalesce(unhex(blob_id, '-'), blob_id) ELSE blob_id END,
	state,
	size_bytes,
	created_at,
	last_uploaded_at,
	delete_after
FROM `blobs`;--> statement-breakpoint
DROP TABLE `blobs`;--> statement-breakpoint
ALTER TABLE `__new_blobs` RENAME TO `blobs`;--> statement-breakpoint
CREATE TABLE `__new_coordinator_state` (
	`id` integer PRIMARY KEY NOT NULL,
	`vault_id` blob NOT NULL,
	`current_cursor` integer DEFAULT 0 NOT NULL,
	`storage_used_bytes` integer DEFAULT 0 NOT NULL,
	`storage_limit_bytes` integer NOT NULL,
	`max_file_size_bytes` integer NOT NULL,
	`version_history_retention_days` integer DEFAULT 1 NOT NULL,
	`last_commit_at` integer,
	`last_gc_at` integer,
	`sync_paused_at` integer,
	`sync_pause_reason` text,
	CONSTRAINT "check_vault_id_uuid" CHECK(typeof("vault_id") = 'blob' AND length("vault_id") = 16)
);
--> statement-breakpoint
INSERT INTO `__new_coordinator_state`("id", "vault_id", "current_cursor", "storage_used_bytes", "storage_limit_bytes", "max_file_size_bytes", "version_history_retention_days", "last_commit_at", "last_gc_at", "sync_paused_at", "sync_pause_reason")
SELECT
	id,
	CASE WHEN length(CAST(vault_id AS BLOB)) = 36
		AND lower(vault_id) = vault_id
		AND (vault_id GLOB '????????-????-[1-8]???-[89ab]???-????????????'
			OR vault_id IN ('00000000-0000-0000-0000-000000000000', 'ffffffff-ffff-ffff-ffff-ffffffffffff'))
		THEN coalesce(unhex(vault_id, '-'), vault_id) ELSE vault_id END,
	current_cursor,
	storage_used_bytes,
	storage_limit_bytes,
	max_file_size_bytes,
	version_history_retention_days,
	last_commit_at,
	last_gc_at,
	sync_paused_at,
	sync_pause_reason
FROM `coordinator_state`;--> statement-breakpoint
DROP TABLE `coordinator_state`;--> statement-breakpoint
ALTER TABLE `__new_coordinator_state` RENAME TO `coordinator_state`;--> statement-breakpoint
CREATE TABLE `__new_entries` (
	`entry_id` blob PRIMARY KEY NOT NULL,
	`revision` integer NOT NULL,
	`blob_id` blob,
	`encrypted_metadata` text NOT NULL,
	`deleted` integer DEFAULT 0 NOT NULL,
	`updated_seq` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`updated_by_user_id` text NOT NULL,
	`updated_by_local_vault_id` blob NOT NULL,
	`last_mutation_id` blob,
	CONSTRAINT "check_entry_id_uuid" CHECK(typeof("entry_id") = 'blob' AND length("entry_id") = 16),
	CONSTRAINT "check_blob_id_uuid" CHECK("blob_id" IS NULL OR (typeof("blob_id") = 'blob' AND length("blob_id") = 16)),
	CONSTRAINT "check_updated_by_local_vault_id_uuid" CHECK(typeof("updated_by_local_vault_id") = 'blob' AND length("updated_by_local_vault_id") = 16),
	CONSTRAINT "check_last_mutation_id_uuid" CHECK("last_mutation_id" IS NULL OR (typeof("last_mutation_id") = 'blob' AND length("last_mutation_id") = 16))
);
--> statement-breakpoint
INSERT INTO `__new_entries`("entry_id", "revision", "blob_id", "encrypted_metadata", "deleted", "updated_seq", "updated_at", "updated_by_user_id", "updated_by_local_vault_id", "last_mutation_id")
SELECT
	CASE WHEN length(CAST(entry_id AS BLOB)) = 36
		AND lower(entry_id) = entry_id
		AND (entry_id GLOB '????????-????-[1-8]???-[89ab]???-????????????'
			OR entry_id IN ('00000000-0000-0000-0000-000000000000', 'ffffffff-ffff-ffff-ffff-ffffffffffff'))
		THEN coalesce(unhex(entry_id, '-'), entry_id) ELSE entry_id END,
	revision,
	CASE WHEN length(CAST(blob_id AS BLOB)) = 36
		AND lower(blob_id) = blob_id
		AND (blob_id GLOB '????????-????-[1-8]???-[89ab]???-????????????'
			OR blob_id IN ('00000000-0000-0000-0000-000000000000', 'ffffffff-ffff-ffff-ffff-ffffffffffff'))
		THEN coalesce(unhex(blob_id, '-'), blob_id) ELSE blob_id END,
	encrypted_metadata,
	deleted,
	updated_seq,
	updated_at,
	updated_by_user_id,
	CASE WHEN length(CAST(updated_by_local_vault_id AS BLOB)) = 36
		AND lower(updated_by_local_vault_id) = updated_by_local_vault_id
		AND (updated_by_local_vault_id GLOB '????????-????-[1-8]???-[89ab]???-????????????'
			OR updated_by_local_vault_id IN ('00000000-0000-0000-0000-000000000000', 'ffffffff-ffff-ffff-ffff-ffffffffffff'))
		THEN coalesce(unhex(updated_by_local_vault_id, '-'), updated_by_local_vault_id) ELSE updated_by_local_vault_id END,
	CASE WHEN length(CAST(last_mutation_id AS BLOB)) = 36
		AND lower(last_mutation_id) = last_mutation_id
		AND (last_mutation_id GLOB '????????-????-[1-8]???-[89ab]???-????????????'
			OR last_mutation_id IN ('00000000-0000-0000-0000-000000000000', 'ffffffff-ffff-ffff-ffff-ffffffffffff'))
		THEN coalesce(unhex(last_mutation_id, '-'), last_mutation_id) ELSE last_mutation_id END
FROM `entries`;--> statement-breakpoint
DROP TABLE `entries`;--> statement-breakpoint
ALTER TABLE `__new_entries` RENAME TO `entries`;--> statement-breakpoint
CREATE TABLE `__new_entry_versions` (
	`version_id` blob PRIMARY KEY NOT NULL,
	`entry_id` blob NOT NULL,
	`source_revision` integer NOT NULL,
	`op_type` text NOT NULL,
	`blob_id` blob,
	`encrypted_metadata` text NOT NULL,
	`reason` text NOT NULL,
	`bucket_start_ms` integer,
	`captured_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`created_by_user_id` text NOT NULL,
	`created_by_local_vault_id` blob NOT NULL,
	CONSTRAINT "check_version_id_uuid" CHECK(typeof("version_id") = 'blob' AND length("version_id") = 16),
	CONSTRAINT "check_entry_id_uuid" CHECK(typeof("entry_id") = 'blob' AND length("entry_id") = 16),
	CONSTRAINT "check_blob_id_uuid" CHECK("blob_id" IS NULL OR (typeof("blob_id") = 'blob' AND length("blob_id") = 16)),
	CONSTRAINT "check_created_by_local_vault_id_uuid" CHECK(typeof("created_by_local_vault_id") = 'blob' AND length("created_by_local_vault_id") = 16)
);
--> statement-breakpoint
INSERT INTO `__new_entry_versions`("version_id", "entry_id", "source_revision", "op_type", "blob_id", "encrypted_metadata", "reason", "bucket_start_ms", "captured_at", "expires_at", "created_by_user_id", "created_by_local_vault_id")
SELECT
	CASE WHEN length(CAST(version_id AS BLOB)) = 36
		AND lower(version_id) = version_id
		AND (version_id GLOB '????????-????-[1-8]???-[89ab]???-????????????'
			OR version_id IN ('00000000-0000-0000-0000-000000000000', 'ffffffff-ffff-ffff-ffff-ffffffffffff'))
		THEN coalesce(unhex(version_id, '-'), version_id) ELSE version_id END,
	CASE WHEN length(CAST(entry_id AS BLOB)) = 36
		AND lower(entry_id) = entry_id
		AND (entry_id GLOB '????????-????-[1-8]???-[89ab]???-????????????'
			OR entry_id IN ('00000000-0000-0000-0000-000000000000', 'ffffffff-ffff-ffff-ffff-ffffffffffff'))
		THEN coalesce(unhex(entry_id, '-'), entry_id) ELSE entry_id END,
	source_revision,
	op_type,
	CASE WHEN length(CAST(blob_id AS BLOB)) = 36
		AND lower(blob_id) = blob_id
		AND (blob_id GLOB '????????-????-[1-8]???-[89ab]???-????????????'
			OR blob_id IN ('00000000-0000-0000-0000-000000000000', 'ffffffff-ffff-ffff-ffff-ffffffffffff'))
		THEN coalesce(unhex(blob_id, '-'), blob_id) ELSE blob_id END,
	encrypted_metadata,
	reason,
	bucket_start_ms,
	captured_at,
	expires_at,
	created_by_user_id,
	CASE WHEN length(CAST(created_by_local_vault_id AS BLOB)) = 36
		AND lower(created_by_local_vault_id) = created_by_local_vault_id
		AND (created_by_local_vault_id GLOB '????????-????-[1-8]???-[89ab]???-????????????'
			OR created_by_local_vault_id IN ('00000000-0000-0000-0000-000000000000', 'ffffffff-ffff-ffff-ffff-ffffffffffff'))
		THEN coalesce(unhex(created_by_local_vault_id, '-'), created_by_local_vault_id) ELSE created_by_local_vault_id END
FROM `entry_versions`;--> statement-breakpoint
DROP TABLE `entry_versions`;--> statement-breakpoint
ALTER TABLE `__new_entry_versions` RENAME TO `entry_versions`;--> statement-breakpoint
CREATE TABLE `__new_local_vault_connections` (
	`user_id` text NOT NULL,
	`local_vault_id` blob NOT NULL,
	`last_connected_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `local_vault_id`),
	CONSTRAINT "check_local_vault_id_uuid" CHECK(typeof("local_vault_id") = 'blob' AND length("local_vault_id") = 16)
);
--> statement-breakpoint
INSERT INTO `__new_local_vault_connections`("user_id", "local_vault_id", "last_connected_at")
SELECT
	user_id,
	CASE WHEN length(CAST(local_vault_id AS BLOB)) = 36
		AND lower(local_vault_id) = local_vault_id
		AND (local_vault_id GLOB '????????-????-[1-8]???-[89ab]???-????????????'
			OR local_vault_id IN ('00000000-0000-0000-0000-000000000000', 'ffffffff-ffff-ffff-ffff-ffffffffffff'))
		THEN coalesce(unhex(local_vault_id, '-'), local_vault_id) ELSE local_vault_id END,
	last_connected_at
FROM `local_vault_connections`;--> statement-breakpoint
DROP TABLE `local_vault_connections`;--> statement-breakpoint
ALTER TABLE `__new_local_vault_connections` RENAME TO `local_vault_connections`;--> statement-breakpoint
CREATE INDEX `idx_blobs_state_delete_after` ON `blobs` (`state`,`delete_after`);--> statement-breakpoint
CREATE INDEX `idx_entries_updated_seq_entry_id` ON `entries` (`updated_seq`,`entry_id`);--> statement-breakpoint
CREATE INDEX `idx_entries_blob_id` ON `entries` (`blob_id`);--> statement-breakpoint
CREATE INDEX `idx_entry_versions_entry_captured_at` ON `entry_versions` (`entry_id`,`captured_at`,`version_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `idx_entry_versions_auto_bucket` ON `entry_versions` (`entry_id`,`reason`,`bucket_start_ms`);--> statement-breakpoint
CREATE INDEX `idx_entry_versions_expires_at` ON `entry_versions` (`expires_at`);--> statement-breakpoint
CREATE INDEX `idx_entry_versions_blob_expires_at` ON `entry_versions` (`blob_id`,`expires_at`);
