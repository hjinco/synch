ALTER TABLE `polar_subscription` ADD `expiry_refreshed` integer DEFAULT false NOT NULL;--> statement-breakpoint
-- Leave historical expirations to manual reconciliation.
UPDATE `polar_subscription` SET `expiry_refreshed` = 1
WHERE `period_end` <= CAST(unixepoch('subsecond') * 1000 AS INTEGER);
--> statement-breakpoint
CREATE INDEX `polar_subscription_expiry_idx` ON `polar_subscription` (`expiry_refreshed`,`period_end`);