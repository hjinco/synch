DELETE FROM vault_key_wrapper
WHERE user_id IS NULL AND kind = 'password';
