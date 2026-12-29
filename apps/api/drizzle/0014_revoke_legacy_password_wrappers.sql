-- Migration 0007 copied legacy passwords to individual members. Retire the
-- originals only if every user with access has a current password wrapper.
UPDATE vault_key_wrapper
SET revoked_at = CAST(unixepoch('subsecond') * 1000 AS INTEGER)
WHERE kind = 'password' AND user_id IS NULL AND revoked_at IS NULL
  AND vault_id IN (
    SELECT v.id
    FROM vault v
    JOIN vault_membership m ON m.vault_id = v.id AND m.status = 'active'
    JOIN member org ON org.organization_id = v.organization_id AND org.user_id = m.user_id
    LEFT JOIN vault_key_wrapper w ON w.vault_id = v.id AND w.user_id = m.user_id
      AND w.kind = 'password' AND w.key_version = v.active_key_version AND w.revoked_at IS NULL
    WHERE v.deleted_at IS NULL
    GROUP BY v.id
    HAVING count(w.id) = count(*)
  );
