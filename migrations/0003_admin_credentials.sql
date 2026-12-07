ALTER TABLE provider_accounts ADD COLUMN label TEXT CHECK (length(label) BETWEEN 1 AND 100);

CREATE TABLE provider_credentials (
  account_id TEXT NOT NULL PRIMARY KEY REFERENCES provider_accounts(id) ON DELETE CASCADE,
  iv TEXT NOT NULL CHECK (length(iv) = 16),
  ciphertext TEXT NOT NULL CHECK (length(ciphertext) BETWEEN 24 AND 5484)
) STRICT;
