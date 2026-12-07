CREATE TABLE gateway_settings (
  key TEXT NOT NULL PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 100),
  iv TEXT NOT NULL CHECK (length(iv) = 16),
  ciphertext TEXT NOT NULL CHECK (length(ciphertext) BETWEEN 24 AND 5484),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
) STRICT;
