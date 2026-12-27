DROP INDEX `idx_blobs_state_delete_after`;--> statement-breakpoint
CREATE INDEX `idx_blobs_state_delete_after` ON `blobs` (`state`,`delete_after`,`blob_id`);--> statement-breakpoint
DROP INDEX `idx_entry_versions_expires_at`;--> statement-breakpoint
CREATE INDEX `idx_entry_versions_expires_at` ON `entry_versions` (`expires_at`,`version_id`);