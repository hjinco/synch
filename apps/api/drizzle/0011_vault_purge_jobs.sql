CREATE TABLE `vault_purge_job` (
	`vault_id` text PRIMARY KEY NOT NULL,
	`status` text NOT NULL,
	`available_at` integer NOT NULL,
	`attempt` integer DEFAULT 0 NOT NULL,
	`last_error` text,
	`purged_at` integer,
	`notice` text
);
--> statement-breakpoint
CREATE INDEX `vault_purge_job_available_idx` ON `vault_purge_job` (`available_at`);--> statement-breakpoint
INSERT INTO vault_purge_job (vault_id, status, available_at, last_error)
SELECT id, 'queued', deleted_at, purge_error FROM vault WHERE deleted_at IS NOT NULL;
--> statement-breakpoint
ALTER TABLE `vault` DROP COLUMN `purge_status`;--> statement-breakpoint
ALTER TABLE `vault` DROP COLUMN `purge_error`;