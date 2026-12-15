-- Existing rows keep their v2 keys, staging deadlines and usage. Add in place
-- and attach the checks together on the last column to validate blobs in one pass.
ALTER TABLE `blobs` ADD COLUMN `kind` text DEFAULT 'whole' NOT NULL;--> statement-breakpoint
ALTER TABLE `blobs` ADD COLUMN `owner_entry_id` blob;--> statement-breakpoint
ALTER TABLE `blobs` ADD COLUMN `cipher_sha256` blob;--> statement-breakpoint
ALTER TABLE `blobs` ADD COLUMN `io_until` integer;--> statement-breakpoint
ALTER TABLE `blobs` ADD COLUMN `storage_generation` blob;--> statement-breakpoint
ALTER TABLE `blobs` ADD COLUMN `staged_root_generation` blob;--> statement-breakpoint
ALTER TABLE `blobs` ADD COLUMN `page_members` integer
	CONSTRAINT "check_owner_entry_id_uuid" CHECK("owner_entry_id" IS NULL OR (typeof("owner_entry_id") = 'blob' AND length("owner_entry_id") = 16))
	CONSTRAINT "check_storage_generation_uuid" CHECK("storage_generation" IS NULL OR (typeof("storage_generation") = 'blob' AND length("storage_generation") = 16))
	CONSTRAINT "check_staged_root_generation_uuid" CHECK("staged_root_generation" IS NULL OR (typeof("staged_root_generation") = 'blob' AND length("staged_root_generation") = 16))
	CONSTRAINT "check_blob_kind" CHECK("kind" IN ('whole', 'block', 'manifest', 'page'))
	CONSTRAINT "check_blob_state" CHECK("kind" = 'whole' OR "state" IN ('staged', 'live', 'pending_delete', 'deleting'))
	CONSTRAINT "check_blob_owner" CHECK("kind" = 'whole' OR "owner_entry_id" IS NOT NULL)
	CONSTRAINT "check_blob_checksum" CHECK("cipher_sha256" IS NULL OR
			(typeof("cipher_sha256") = 'blob' AND length("cipher_sha256") = 32))
	CONSTRAINT "check_confirmed_checksum" CHECK("kind" = 'whole' OR
			"state" NOT IN ('live', 'pending_delete') OR "cipher_sha256" IS NOT NULL)
	CONSTRAINT "check_blob_deadline" CHECK("kind" = 'whole' OR
			"state" NOT IN ('pending_delete', 'deleting') OR
			(typeof("delete_after") = 'integer' AND "delete_after" >= 0))
	CONSTRAINT "check_blob_io_until" CHECK("io_until" IS NULL OR
			(typeof("io_until") = 'integer' AND "io_until" >= 0))
	CONSTRAINT "check_blob_generation" CHECK(("kind" = 'whole' AND "storage_generation" IS NULL) OR
			("kind" <> 'whole' AND "storage_generation" IS NOT NULL AND
			typeof("size_bytes") = 'integer' AND "size_bytes" >= 0))
	CONSTRAINT "check_staged_generation" CHECK(("kind" <> 'whole' AND "state" = 'staged')
			= ("staged_root_generation" IS NOT NULL))
	CONSTRAINT "check_page_members" CHECK(("kind" = 'page' AND typeof("page_members") = 'integer'
			AND "page_members" > 0) OR ("kind" <> 'page' AND "page_members" IS NULL));
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_storage_generation` ON `blobs` (`storage_generation`) WHERE "storage_generation" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `idx_blobs_pending_io` ON `blobs` (`io_until`,`blob_id`) WHERE "io_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `idx_entries_deleted_updated` ON `entries` (`updated_at`,`entry_id`) WHERE "deleted" = 1;--> statement-breakpoint
CREATE INDEX `idx_entry_versions_revision` ON `entry_versions` (`entry_id`,`source_revision`,`blob_id`,`expires_at`);--> statement-breakpoint
ALTER TABLE `coordinator_state` ADD COLUMN `usage_epoch` integer DEFAULT 0 NOT NULL
	CONSTRAINT "check_usage_epoch" CHECK(typeof("usage_epoch") = 'integer' AND "usage_epoch" >= 0);
--> statement-breakpoint
-- Keep the table options below when regenerating these tables with Drizzle Kit.
CREATE TABLE `mutation_receipts` (
	`local_vault_id` blob NOT NULL,
	`mutation_id` blob NOT NULL,
	`user_id` text NOT NULL,
	`entry_id` blob NOT NULL,
	`request_hash` blob NOT NULL,
	`upload_request_hash` blob,
	`restore_source_revision` integer,
	`revision` integer NOT NULL,
	`cursor` integer NOT NULL,
	`expires_at` integer NOT NULL,
	PRIMARY KEY(`local_vault_id`, `mutation_id`),
	CONSTRAINT "check_local_vault_id_uuid" CHECK(typeof("local_vault_id") = 'blob' AND length("local_vault_id") = 16),
	CONSTRAINT "check_mutation_id_uuid" CHECK(typeof("mutation_id") = 'blob' AND length("mutation_id") = 16),
	CONSTRAINT "check_entry_id_uuid" CHECK(typeof("entry_id") = 'blob' AND length("entry_id") = 16),
	CONSTRAINT "check_receipt_hash" CHECK(length("request_hash") = 32),
	CONSTRAINT "check_receipt_upload_hash" CHECK(length("upload_request_hash") = 32),
	CONSTRAINT "check_restore_revision" CHECK("restore_source_revision" > 0),
	CONSTRAINT "check_receipt_result" CHECK("revision" > 0 AND "cursor" > 0 AND "expires_at" >= 0)
) STRICT, WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX `idx_receipt_expiry` ON `mutation_receipts` (`expires_at`);--> statement-breakpoint
CREATE TABLE `object_members` (
	`parent_id` blob NOT NULL,
	`child_id` blob NOT NULL,
	`declaration_batch` integer NOT NULL,
	`created_here` integer NOT NULL,
	PRIMARY KEY(`parent_id`, `declaration_batch`, `child_id`),
	FOREIGN KEY (`parent_id`) REFERENCES `blobs`(`blob_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`child_id`) REFERENCES `blobs`(`blob_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "check_distinct_endpoints" CHECK("parent_id" <> "child_id"),
	CONSTRAINT "check_declaration_batch" CHECK("declaration_batch" >= 0),
	CONSTRAINT "check_created_here" CHECK("created_here" IN (0, 1))
) STRICT, WITHOUT ROWID;
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_members_child` ON `object_members` (`child_id`,`parent_id`);--> statement-breakpoint
CREATE TABLE `transfers` (
	`transfer_id` blob PRIMARY KEY NOT NULL,
	`direction` text NOT NULL,
	`user_id` text NOT NULL,
	`local_vault_id` blob NOT NULL,
	`entry_id` blob NOT NULL,
	`root_id` blob NOT NULL,
	`mutation_id` blob,
	`base_revision` integer,
	`request_hash` blob,
	`phase` text NOT NULL,
	`expires_at` integer NOT NULL,
	`member_kind` text,
	`expected_members` integer,
	`declared_members` integer DEFAULT 0 NOT NULL,
	`missing_count` integer DEFAULT 0 NOT NULL,
	CONSTRAINT "check_transfer_id_uuid" CHECK(typeof("transfer_id") = 'blob' AND length("transfer_id") = 16),
	CONSTRAINT "check_local_vault_id_uuid" CHECK(typeof("local_vault_id") = 'blob' AND length("local_vault_id") = 16),
	CONSTRAINT "check_entry_id_uuid" CHECK(typeof("entry_id") = 'blob' AND length("entry_id") = 16),
	CONSTRAINT "check_root_id_uuid" CHECK(typeof("root_id") = 'blob' AND length("root_id") = 16),
	CONSTRAINT "check_mutation_id_uuid" CHECK("mutation_id" IS NULL OR (typeof("mutation_id") = 'blob' AND length("mutation_id") = 16)),
	CONSTRAINT "check_transfer_direction" CHECK("direction" IN ('upload', 'read')),
	CONSTRAINT "check_transfer_phase" CHECK("phase" IN ('open', 'sealed', 'committed', 'closed')),
	CONSTRAINT "check_member_kind" CHECK("member_kind" IN ('block', 'page')),
	CONSTRAINT "check_transfer_hash" CHECK(length("request_hash") = 32),
	CONSTRAINT "check_upload_identity" CHECK("direction" <> 'upload' OR
		("mutation_id" IS NOT NULL AND "request_hash" IS NOT NULL AND
		"base_revision" IS NOT NULL AND "base_revision" >= 0)),
	CONSTRAINT "check_upload_members" CHECK("direction" <> 'upload' OR
		("expected_members" IS NOT NULL AND "declared_members" <= "expected_members" AND
		(("member_kind" IS NULL AND "expected_members" = 0) OR
		 ("member_kind" IS NOT NULL AND "expected_members" > 0)))),
	CONSTRAINT "check_transfer_counters" CHECK("expires_at" >= 0 AND
		"declared_members" >= 0 AND "missing_count" >= 0),
	CONSTRAINT "check_sealed_upload" CHECK("direction" <> 'upload' OR
		"phase" NOT IN ('sealed', 'committed') OR
		("declared_members" = "expected_members" AND "missing_count" = 0))
) STRICT;
--> statement-breakpoint
CREATE INDEX `idx_transfer_ttl` ON `transfers` (`phase`,`expires_at`,`transfer_id`);--> statement-breakpoint
CREATE INDEX `idx_transfer_root` ON `transfers` (`root_id`,`phase`,`expires_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `idx_one_writer` ON `transfers` (`root_id`) WHERE "direction" = 'upload' AND "phase" IN ('open', 'sealed');--> statement-breakpoint
CREATE UNIQUE INDEX `idx_active_upload_mutation` ON `transfers` (`local_vault_id`,`mutation_id`) WHERE "direction" = 'upload' AND "phase" IN ('open', 'sealed');
