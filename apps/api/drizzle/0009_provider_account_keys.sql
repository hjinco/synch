-- Managed D1 migrates before the Worker rolls out. Keep the legacy lookup
-- available until all Workers (including rollback versions) use provider_id.
DROP INDEX `account_issuer_accountId_uidx`;--> statement-breakpoint
UPDATE `account`
SET `account_id` = json_array(`issuer`, `account_id`)
WHERE `provider_id` = 'oidc';--> statement-breakpoint
CREATE UNIQUE INDEX `account_providerId_accountId_uidx` ON `account` (`provider_id`,`account_id`);--> statement-breakpoint
CREATE INDEX `account_issuer_accountId_idx` ON `account` (`issuer`,`account_id`);--> statement-breakpoint
-- Better Auth 1.7.30 omits issuer on insert. Preserve the exact 1.7.1
-- namespaces for social accounts created while both versions serve traffic.
-- Password accounts already have the correct local:credential default.
CREATE TRIGGER `account_legacy_social_issuer`
AFTER INSERT ON `account`
WHEN NEW.provider_id IN ('google', 'github') AND NEW.issuer = 'local:credential'
BEGIN
  UPDATE account SET issuer = CASE NEW.provider_id
    WHEN 'google' THEN 'https://accounts.google.com'
    WHEN 'github' THEN 'local:oauth:github'
  END WHERE id = NEW.id;
END;
