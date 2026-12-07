CREATE TABLE provider_accounts (
  id TEXT NOT NULL PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 100),
  provider TEXT NOT NULL CHECK (provider IN ('openai', 'anthropic')),
  secret_ref TEXT NOT NULL UNIQUE CHECK (length(secret_ref) BETWEEN 1 AND 100),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
) STRICT;

CREATE TABLE models (
  id TEXT NOT NULL PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 200),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
) STRICT;

CREATE TABLE model_routes (
  model_id TEXT NOT NULL REFERENCES models(id) ON DELETE CASCADE,
  priority INTEGER NOT NULL CHECK (priority BETWEEN 1 AND 8),
  account_id TEXT NOT NULL REFERENCES provider_accounts(id),
  upstream_model TEXT NOT NULL CHECK (length(upstream_model) BETWEEN 1 AND 200),
  PRIMARY KEY (model_id, priority),
  UNIQUE (model_id, account_id, upstream_model)
) STRICT;

CREATE INDEX model_routes_account ON model_routes (account_id);

CREATE TABLE router_keys (
  id TEXT NOT NULL PRIMARY KEY,
  label TEXT NOT NULL CHECK (length(label) > 0),
  key_hash TEXT NOT NULL UNIQUE CHECK (length(key_hash) = 64 AND key_hash NOT GLOB '*[^0-9a-f]*'),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  expires_at INTEGER CHECK (expires_at > created_at),
  revoked_at INTEGER
) STRICT;
