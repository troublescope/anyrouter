PRAGMA defer_foreign_keys = ON;

CREATE TABLE provider_accounts_new (
  id TEXT NOT NULL PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 100),
  provider TEXT NOT NULL CHECK (provider IN ('openai', 'anthropic', 'openrouter', 'agentrouter', 'opencode', 'freepi', 'fortytwo', 'megaseek', 'nvidia', 'numes', 'antigravity')),
  secret_ref TEXT NOT NULL UNIQUE CHECK (length(secret_ref) BETWEEN 1 AND 100),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  label TEXT CHECK (length(label) BETWEEN 1 AND 100)
) STRICT;

INSERT INTO provider_accounts_new (id, provider, secret_ref, enabled, created_at, label)
SELECT id, provider, secret_ref, enabled, created_at, label FROM provider_accounts;

DROP TABLE provider_accounts;

ALTER TABLE provider_accounts_new RENAME TO provider_accounts;
