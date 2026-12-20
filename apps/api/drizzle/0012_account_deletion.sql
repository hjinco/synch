CREATE TABLE `sharing_revocation` (
	`vault_id` text NOT NULL,
	`user_id` text NOT NULL,
	`access_version` integer NOT NULL,
	PRIMARY KEY(`vault_id`, `user_id`),
	FOREIGN KEY (`vault_id`) REFERENCES `sharing_refresh`(`vault_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `sharing_refresh_created_vault_idx` ON `sharing_refresh` (`created_at`,`vault_id`);