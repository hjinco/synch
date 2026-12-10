-- Deploy the Worker that no longer selects account.issuer before applying this.
DROP TRIGGER `account_legacy_social_issuer`;--> statement-breakpoint
DROP INDEX `account_issuer_accountId_idx`;--> statement-breakpoint
ALTER TABLE `account` DROP COLUMN `issuer`;
