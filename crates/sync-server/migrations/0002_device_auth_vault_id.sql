-- Stable id for this vault's alert group. Not a host name, not plaintext.
ALTER TABLE device_auth ADD COLUMN vault_id TEXT;
