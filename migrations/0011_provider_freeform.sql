-- Final provider_accounts rebuild: `provider` becomes free-form text (length
-- checked only) so adding a provider adapter in code never needs another
-- migration.
--
-- D1 executes migration statements without session pragmas spanning files,
-- so this uses a pragma-free swap: build the new parent and new children
-- (children reference `provider_accounts_new`), drop the old tables, then
-- rename the new parent into place — SQLite rewrites the new children's FK
-- references to the final name. Data is copied across; nothing cascades.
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

CREATE TABLE provider_credentials_new (
  account_id TEXT NOT NULL PRIMARY KEY REFERENCES provider_accounts_new(id) ON DELETE CASCADE,
  iv TEXT NOT NULL CHECK (length(iv) = 16),
  ciphertext TEXT NOT NULL CHECK (length(ciphertext) BETWEEN 24 AND 5484)
) STRICT;

INSERT INTO provider_credentials_new (account_id, iv, ciphertext)
SELECT account_id, iv, ciphertext FROM provider_credentials;

CREATE TABLE model_routes_new (
  model_id TEXT NOT NULL REFERENCES models(id) ON DELETE CASCADE,
  priority INTEGER NOT NULL CHECK (priority BETWEEN 1 AND 8),
  account_id TEXT NOT NULL REFERENCES provider_accounts_new(id),
  upstream_model TEXT NOT NULL CHECK (length(upstream_model) BETWEEN 1 AND 200),
  PRIMARY KEY (model_id, priority),
  UNIQUE (model_id, account_id, upstream_model)
) STRICT;

INSERT INTO model_routes_new (model_id, priority, account_id, upstream_model)
SELECT model_id, priority, account_id, upstream_model FROM model_routes;

CREATE INDEX model_routes_account_new ON model_routes_new (account_id);

CREATE TABLE usage_logs_new (
  request_id TEXT NOT NULL PRIMARY KEY,
  router_key_id TEXT REFERENCES router_keys(id) ON DELETE SET NULL,
  account_id TEXT REFERENCES provider_accounts_new(id) ON DELETE SET NULL,
  requested_model TEXT NOT NULL,
  provider TEXT,
  upstream_model TEXT,
  http_status INTEGER NOT NULL CHECK (http_status BETWEEN 100 AND 599),
  error_code TEXT,
  streamed INTEGER NOT NULL CHECK (streamed IN (0, 1)),
  latency_ms INTEGER NOT NULL CHECK (latency_ms >= 0),
  prompt_tokens INTEGER CHECK (prompt_tokens >= 0),
  completion_tokens INTEGER CHECK (completion_tokens >= 0),
  cost_usd_micros INTEGER CHECK (cost_usd_micros >= 0),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  cached_tokens INTEGER CHECK (cached_tokens >= 0)
) STRICT;

INSERT INTO usage_logs_new (request_id, router_key_id, account_id, requested_model, provider, upstream_model,
  http_status, error_code, streamed, latency_ms, prompt_tokens, completion_tokens, cost_usd_micros, created_at, cached_tokens)
SELECT request_id, router_key_id, account_id, requested_model, provider, upstream_model,
  http_status, error_code, streamed, latency_ms, prompt_tokens, completion_tokens, cost_usd_micros, created_at, cached_tokens
FROM usage_logs;

CREATE INDEX usage_logs_time_new ON usage_logs_new (created_at DESC);
CREATE INDEX usage_logs_key_time_new ON usage_logs_new (router_key_id, created_at DESC);
CREATE INDEX usage_logs_account_new ON usage_logs_new (account_id);

DROP TABLE provider_credentials;
DROP TABLE model_routes;
DROP TABLE usage_logs;
DROP TABLE provider_accounts;

ALTER TABLE provider_accounts_new RENAME TO provider_accounts;
ALTER TABLE provider_credentials_new RENAME TO provider_credentials;
ALTER TABLE model_routes_new RENAME TO model_routes;
ALTER TABLE usage_logs_new RENAME TO usage_logs;

DROP INDEX model_routes_account_new;
CREATE INDEX model_routes_account ON model_routes (account_id);
DROP INDEX usage_logs_time_new;
CREATE INDEX usage_logs_time ON usage_logs (created_at DESC);
DROP INDEX usage_logs_key_time_new;
CREATE INDEX usage_logs_key_time ON usage_logs (router_key_id, created_at DESC);
DROP INDEX usage_logs_account_new;
CREATE INDEX usage_logs_account ON usage_logs (account_id);
