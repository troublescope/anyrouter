-- Final provider_accounts rebuild: `provider` becomes free-form text (length
-- checked only) so adding a provider adapter in code never needs another
-- migration. Uses the rename-swap procedure with legacy_alter_table=ON so
-- FK references in provider_credentials/model_routes keep pointing at the
-- table *name* (now the new table) and DROP of the backup cannot cascade
-- into credentials the way the previous rebuild pattern did.
PRAGMA legacy_alter_table = ON;

CREATE TABLE provider_accounts_new (
  id TEXT NOT NULL PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 100),
  provider TEXT NOT NULL CHECK (length(provider) BETWEEN 1 AND 32),
  secret_ref TEXT NOT NULL UNIQUE CHECK (length(secret_ref) BETWEEN 1 AND 100),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  label TEXT CHECK (length(label) BETWEEN 1 AND 100)
) STRICT;

INSERT INTO provider_accounts_new (id, provider, secret_ref, enabled, created_at, label)
SELECT id, provider, secret_ref, enabled, created_at, label FROM provider_accounts;

ALTER TABLE provider_accounts RENAME TO provider_accounts_backup;
ALTER TABLE provider_accounts_new RENAME TO provider_accounts;
DROP TABLE provider_accounts_backup;

PRAGMA legacy_alter_table = OFF;
