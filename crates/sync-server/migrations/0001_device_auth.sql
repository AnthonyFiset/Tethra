-- One row: the argon2id verifier of the vault auth key.
-- Never vault plaintext, never the auth key itself.

CREATE TABLE device_auth (
    singleton SMALLINT PRIMARY KEY DEFAULT 1 CHECK (singleton = 1),
    verifier TEXT NOT NULL,
    created_at_unix BIGINT NOT NULL
);
