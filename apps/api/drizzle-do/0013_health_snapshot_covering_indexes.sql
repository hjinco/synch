CREATE INDEX `idx_blobs_state_delete_after_cov` ON `blobs` (`state`,`delete_after`,`io_until`,`blob_id`) WHERE "blobs"."state" = 'pending_delete' AND "blobs"."io_until" IS NULL;--> statement-breakpoint
CREATE INDEX `idx_blobs_state_kind_uploaded` ON `blobs` (`state`,`kind`,`last_uploaded_at`,`blob_id`);--> statement-breakpoint
CREATE INDEX `idx_entries_active` ON `entries` (`deleted`) WHERE "entries"."deleted" = 0;--> statement-breakpoint
CREATE INDEX `idx_local_vault_connections_last_connected_at` ON `local_vault_connections` (`last_connected_at`);