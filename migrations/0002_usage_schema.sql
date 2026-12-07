-- Reserved for usage logging. The MVP does not write to this table.
CREATE TABLE usage_logs (
  request_id TEXT NOT NULL PRIMARY KEY,
  router_key_id TEXT REFERENCES router_keys(id) ON DELETE SET NULL,
  account_id TEXT REFERENCES provider_accounts(id) ON DELETE SET NULL,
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
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
) STRICT;

CREATE INDEX usage_logs_time ON usage_logs (created_at DESC);
CREATE INDEX usage_logs_key_time ON usage_logs (router_key_id, created_at DESC);
CREATE INDEX usage_logs_account ON usage_logs (account_id);
