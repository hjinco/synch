DROP INDEX `idx_transfer_root`;--> statement-breakpoint
CREATE INDEX `idx_read_transfer_root` ON `transfers` (`root_id`,`expires_at`) WHERE "direction" = 'read' AND "phase" IN ('open', 'sealed');